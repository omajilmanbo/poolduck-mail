import { Prisma } from '@prisma/client';

type QuotaDecision = { admitted: true; now: Date; addressCount: number } | {
  admitted: false; now: Date; scheduledAt: Date;
  reason: 'mock_quota_unavailable' | 'mock_request_limit' | 'mock_address_limit' | 'mock_daily_address_limit';
};

export function nextMockQuotaMinute(at: Date) {
  return new Date(Math.floor(at.getTime() / 60_000) * 60_000 + 60_000);
}

function groupCapacity(maximum: number, perMinute: number, perDay: number) {
  // A zero budget pauses calls. Keep a provisional group until a usable budget exists.
  return Math.min(maximum, perMinute, perDay) || maximum;
}

export async function initialMockGroupCapacity(tx: Prisma.TransactionClient, maximum: number) {
  // Confirmation can still save the approved selection while quota reads are
  // unavailable. The worker always rechecks the current policy before reserving.
  await tx.$executeRawUnsafe('SAVEPOINT initial_mock_group_capacity');
  try {
    const policy = await tx.mockMailQuota.findUnique({ where: { id: 1 },
      select: { addressesPerMinute: true, addressesPerDay: true } });
    return policy ? groupCapacity(maximum, policy.addressesPerMinute, policy.addressesPerDay) : maximum;
  } catch {
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT initial_mock_group_capacity');
    return maximum;
  }
}

// Callers persist their reservation on the sending attempt before committing
// this transaction. Locking the one policy row serializes both kinds of worker.
export async function checkMockMailQuota(tx: Prisma.TransactionClient, requested: number, groupMaximum?: number): Promise<QuotaDecision> {
  await tx.$executeRawUnsafe('SAVEPOINT check_mock_quota');
  try {
    const [policy] = await tx.$queryRaw<Array<{ requests: number; addresses: number; daily: number }>>`
      SELECT requests_per_minute AS requests, addresses_per_minute AS addresses, addresses_per_day AS daily
      FROM mock_mail_quotas WHERE id = 1 FOR UPDATE`;
    if (!policy) throw new Error('Missing mock quota');
    const addressCount = groupMaximum === undefined ? requested
      : Math.min(requested, groupCapacity(groupMaximum, policy.addresses, policy.daily));
    await tx.$executeRaw`DELETE FROM mock_mail_retired_usage
      WHERE minute_utc < date_trunc('day', statement_timestamp() AT TIME ZONE 'UTC')`;
    // Read both sources in one snapshot: a concurrent cleanup transfers a
    // reservation from its attempt to the minute total in one transaction.
    const [usage] = await tx.$queryRaw<Array<{ now: Date; requests: number; addresses: number; daily: number }>>`
      WITH usage AS (
        SELECT provider_invoked_at AS at, 1 AS requests, 1 AS addresses FROM mail_delivery_attempts
        WHERE rfc_message_id IS NULL AND provider_invoked_at >= date_trunc('day', statement_timestamp() AT TIME ZONE 'UTC')
        UNION ALL
        SELECT quota_reserved_at, 1, target_count FROM bulk_mail_attempts
        WHERE quota_reserved_at >= date_trunc('day', statement_timestamp() AT TIME ZONE 'UTC')
        UNION ALL
        SELECT minute_utc, requests, addresses FROM mock_mail_retired_usage
        WHERE minute_utc >= date_trunc('day', statement_timestamp() AT TIME ZONE 'UTC')
      )
      SELECT statement_timestamp() AT TIME ZONE 'UTC' AS now,
        COALESCE(SUM(requests) FILTER (WHERE at >= date_trunc('minute', statement_timestamp() AT TIME ZONE 'UTC')), 0)::float8 AS requests,
        COALESCE(SUM(addresses) FILTER (WHERE at >= date_trunc('minute', statement_timestamp() AT TIME ZONE 'UTC')), 0)::float8 AS addresses,
        COALESCE(SUM(addresses), 0)::float8 AS daily
      FROM usage`;
    const { now } = usage;
    if (usage.daily + addressCount > policy.daily) {
      const tomorrow = new Date(now);
      tomorrow.setUTCHours(24, 0, 0, 0);
      return { admitted: false, now, scheduledAt: tomorrow, reason: 'mock_daily_address_limit' };
    }
    if (usage.requests + 1 > policy.requests || usage.addresses + addressCount > policy.addresses) {
      return { admitted: false, now, scheduledAt: nextMockQuotaMinute(now),
        reason: usage.requests + 1 > policy.requests ? 'mock_request_limit' : 'mock_address_limit' };
    }
    return { admitted: true, now, addressCount };
  } catch {
    // A failed SQL read aborts a PostgreSQL transaction. Restore it before
    // recording the deferral. A lost DB connection still fails the entire claim.
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT check_mock_quota');
    const [{ now }] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT statement_timestamp() AT TIME ZONE 'UTC' AS now`;
    return { admitted: false, now, scheduledAt: nextMockQuotaMinute(now), reason: 'mock_quota_unavailable' };
  }
}
