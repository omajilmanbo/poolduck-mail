import { ConflictException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';

type WindowSnapshot = {
  dbNow: Date;
  latest: Date | null;
  recentCount: number;
  oldest: Date | null;
};

export type OciRateDecision = { admitted: true } | { admitted: false; scheduledAt: Date };

// Interim ADR-019 application pacing: at most one OCI submission reservation per 50 ms
// across all backend instances. This is not an OCI tenancy quota or a daily cap.
const OCI_RATE_LOCK = 19019139;
const OCI_APP_PACE_MS = 50;
const OCI_APP_MAX_PER_SECOND = 20;

// Caller records the admitted attempt before releasing this transaction lock.
export async function checkOciPace(tx: Prisma.TransactionClient) {
  await tx.$queryRawUnsafe('SELECT 1::int AS acquired FROM pg_advisory_xact_lock($1::bigint)', OCI_RATE_LOCK);
  const [window] = await tx.$queryRawUnsafe<WindowSnapshot[]>(`
    WITH recent AS (
      SELECT provider_invoked_at FROM mail_delivery_attempts
      WHERE rfc_message_id IS NOT NULL AND provider_invoked_at >
        (statement_timestamp() AT TIME ZONE 'UTC') - INTERVAL '1 second'
      UNION ALL
      SELECT provider_invoked_at FROM bulk_mail_attempts
      WHERE provider_invoked_at > (statement_timestamp() AT TIME ZONE 'UTC') - INTERVAL '1 second'
    )
    SELECT statement_timestamp() AT TIME ZONE 'UTC' AS "dbNow", MAX(provider_invoked_at) AS latest,
      COUNT(*)::int AS "recentCount", MIN(provider_invoked_at) AS oldest FROM recent
  `);
  if (!window) throw new Error('OCI_EMAIL_RATE_WINDOW_UNAVAILABLE');
  const nextAtMs = Math.max(
    window.dbNow.getTime(),
    window.latest ? window.latest.getTime() + OCI_APP_PACE_MS : 0,
    window.recentCount >= OCI_APP_MAX_PER_SECOND && window.oldest
      ? window.oldest.getTime() + 1_001 : 0,
  );
  return { now: window.dbNow, scheduledAt: nextAtMs > window.dbNow.getTime() ? new Date(nextAtMs) : null };
}

@Injectable()
export class OciMailRateLimiter {
  constructor(private readonly prisma: PrismaService) {}

  async reserve(tenantId: string, mailJobId: string, attemptId: string, rfcMessageId: string): Promise<OciRateDecision> {
    return this.prisma.$transaction(async (tx) => {
      const owner = await tx.$queryRaw<{ id: string }[]>`SELECT j.id FROM mail_jobs j
        JOIN mail_delivery_attempts a ON (a.tenant_id,a.mail_job_id,a.id) = (j.tenant_id,j.id,j.claim_attempt_id)
        WHERE j.id = ${mailJobId}::uuid AND j.tenant_id = ${tenantId}::uuid AND j.delivery_mode = 'oci'
          AND j.status = 'processing' AND j.claim_attempt_id = ${attemptId}::uuid
          AND a.status = 'claimed' AND a.provider_invoked_at IS NULL AND a.completed_at IS NULL FOR UPDATE OF j,a`;
      if (!owner.length) throw new ConflictException('Mail claim changed');
      const { now, scheduledAt } = await checkOciPace(tx);
      if (scheduledAt) {
        await tx.mailJob.update({
          where: { id: mailJobId, tenantId },
          data: {
            status: 'queued', scheduledAt, claimedAt: null, claimAttemptId: null,
            errorMessage: 'PROVIDER_RATE_LIMITED',
          },
        });
        await tx.mailDeliveryAttempt.update({
          where: { id: attemptId, tenantId },
          data: { status: 'deferred', completedAt: now, errorCode: 'PROVIDER_RATE_LIMITED' },
        });
        return { admitted: false, scheduledAt };
      }
      await tx.mailDeliveryAttempt.update({
        where: { id: attemptId, tenantId },
        data: { status: 'invoked', providerInvokedAt: now, rfcMessageId },
      });
      return { admitted: true };
    });
  }
}
