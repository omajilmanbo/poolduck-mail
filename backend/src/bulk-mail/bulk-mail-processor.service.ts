import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { isEmail } from 'class-validator';
import { randomUUID } from 'node:crypto';
import { createAttemptMessageId } from '../mail-jobs/mail-message-id';
import { checkMockMailQuota, nextMockQuotaMinute } from '../mail-jobs/mock-mail-quota';
import { PrismaService } from '../prisma.service';
import { BULK_MAIL_GROUP_CAPACITY, isBulkMailMockEnabled } from './bulk-mail-mode';
import { classifyMockBulkReceipt, MockBulkMailProvider, MockBulkReceipt } from './mock-bulk-mail.provider';

type Tx = Prisma.TransactionClient;
type GroupKey = { tenantId: string; batchId: string; groupId: string };
type Claim = GroupKey & { attemptId: string; reservedAt: Date };
type Target = { id: string; email: string };
export const bulkRetryDelays = [30_000, 120_000, 600_000];

// Each deduplicated address has one stable representative snapshot ID in the attempt.
function uniqueTargets(rows: Target[]): Target[] {
  const unique = new Map<string, Target>();
  for (const row of rows) {
    if (!unique.has(row.email)) unique.set(row.email, row);
  }
  return [...unique.values()];
}

function resultsFor(attemptId: string, targets: Target[], status: string, suppressed: string[] = [], reason?: string) {
  const omitted = new Set(suppressed);
  return {
    messageId: createAttemptMessageId(attemptId, 'bulk.mock.invalid'),
    targets: Object.fromEntries(targets.map(target => [target.id, omitted.has(target.email) ? 'suppressed' : status])),
    ...(reason ? { reason } : {}),
  };
}

export async function groupTargets(tx: Tx, key: GroupKey) {
  return uniqueTargets(await tx.bulkMailRecipient.findMany({
    where: { tenantId: key.tenantId, batchId: key.batchId, groupId: key.groupId },
    orderBy: { id: 'asc' }, select: { id: true, email: true },
  }));
}

// The batch row is locked. Move every person sharing an address together; the
// confirmed person, location, address and content snapshots remain untouched.
async function sizePendingGroup(tx: Tx, key: GroupKey, targets: Target[], capacity: number, retryCount: number, now: Date) {
  if (targets.length <= capacity) return targets;
  const where = { groupId: key.groupId, tenantId: key.tenantId };
  const history = await tx.bulkMailAttempt.findMany({ where, select: {
    status: true, acceptedCount: true, suppressedCount: true, providerCallClosedAt: true,
  } });
  const invoked = history.filter(a => a.status !== 'deferred');
  if (invoked.some(a => a.status !== 'temporary_rejection' || a.acceptedCount || a.suppressedCount || !a.providerCallClosedAt)) {
    await tx.bulkMailGroup.update({ where: { id: key.groupId, tenantId: key.tenantId }, data: { status: 'delivery_unknown' } });
    await stopRemaining(tx, key, now);
    return null;
  }

  const batch = { batchId: key.batchId, tenantId: key.tenantId };
  const last = await tx.bulkMailGroup.aggregate({ where: batch, _max: { position: true } });
  let position = last._max.position!;
  const children = [];
  const assignments = [];
  // A group that actually reached the provider keeps its original attempt and
  // target evidence. Its replacement groups inherit the remaining retry budget.
  const alreadyTried = invoked.length > 0;
  for (let i = alreadyTried ? 0 : capacity; i < targets.length; i += capacity) {
    const id = randomUUID();
    children.push({ ...batch, id, position: ++position, retryCount });
    for (const target of targets.slice(i, i + capacity)) {
      assignments.push(Prisma.sql`(${target.email}::text, ${id}::uuid)`);
    }
  }
  await tx.bulkMailGroup.createMany({ data: children });
  await tx.$executeRaw`UPDATE bulk_mail_recipients r SET group_id = assignment.id
    FROM (VALUES ${Prisma.join(assignments)}) AS assignment(email, id)
    WHERE r.email = assignment.email AND r.tenant_id = ${key.tenantId}::uuid
      AND r.batch_id = ${key.batchId}::uuid AND r.group_id = ${key.groupId}::uuid`;
  if (alreadyTried) {
    await tx.bulkMailGroup.update({ where: { id: key.groupId, tenantId: key.tenantId },
      data: { status: 'regrouped', claimedAt: null } });
    return null;
  }
  return targets.slice(0, capacity);
}

export async function stopRemaining(tx: Tx, key: GroupKey, at: Date) {
  await tx.bulkMailBatch.updateMany({
    where: { tenantId: key.tenantId, id: key.batchId, stoppedAt: null }, data: { stoppedAt: at },
  });
  await tx.bulkMailGroup.updateMany({
    where: { tenantId: key.tenantId, batchId: key.batchId, status: { in: ['queued', 'oci_queued', 'global_oci_queued'] } },
    data: { status: 'stopped', scheduledAt: null },
  });
}

// One database snapshot immediately before each call. Check the entire confirmed
// scope, including operators who have since lost just one of several locations.
export async function checkBulkEligibility(tx: Tx, key: GroupKey) {
  const [check] = await tx.$queryRaw<Array<{ reason: string | null; now: Date }>>`
    SELECT statement_timestamp() AT TIME ZONE 'UTC' AS now, CASE
      WHEN b.stopped_at IS NOT NULL THEN 'batch_stopped'
      WHEN b.eligibility_loss_reason IS NOT NULL THEN b.eligibility_loss_reason
      WHEN t.status <> 'active' OR t.deleted_at IS NOT NULL THEN 'tenant_inactive'
      WHEN s.id IS NULL OR s.status NOT IN ('trial','active') OR s.start_at > (statement_timestamp() AT TIME ZONE 'UTC')
        OR s.end_at <= (statement_timestamp() AT TIME ZONE 'UTC') THEN 'subscription_blocked'
      WHEN u.status <> 'active' OR u.must_change_password OR u.role NOT IN ('operator','tenant_manager')
        THEN 'actor_blocked'
      WHEN EXISTS (
        SELECT 1 FROM bulk_mail_recipients r
        LEFT JOIN locations l ON (l.tenant_id,l.id) = (r.tenant_id,r.location_id)
        LEFT JOIN person_mappings p ON (p.tenant_id,p.location_id,p.id) = (r.tenant_id,r.location_id,r.person_id)
        LEFT JOIN operator_location_assignments a
          ON (a.tenant_id,a.location_id,a.operator_id) = (r.tenant_id,r.location_id,u.id)
        WHERE (r.tenant_id,r.batch_id) = (b.tenant_id,b.id)
          AND (l.id IS NULL OR l.status <> 'active' OR l.deleted_at IS NOT NULL
            OR p.id IS NULL OR p.status <> 'active' OR p.deleted_at IS NOT NULL
            OR bulk_mail_address_key(p.email) <> bulk_mail_address_key(r.email)
            OR (b.delivery_mode = 'oci' AND p.email IS DISTINCT FROM r.email)
            OR (b.requires_legacy_consent AND NOT EXISTS (
              SELECT 1 FROM bulk_mail_consents c WHERE (c.tenant_id,c.person_id,c.location_id,c.email)
                = (r.tenant_id,r.person_id,r.location_id,bulk_mail_address_key(r.email))))
            OR (u.role = 'operator' AND a.id IS NULL)
            OR EXISTS (SELECT 1 FROM bulk_mail_opt_outs o
              WHERE o.tenant_id = r.tenant_id AND bulk_mail_address_key(o.email)
                IN (bulk_mail_address_key(r.email), r.opt_out_alias_key)))
      ) THEN 'recipient_scope_changed'
      WHEN EXISTS (SELECT 1 FROM bulk_mail_recipients r
        WHERE r.tenant_id = b.tenant_id AND r.batch_id = b.id
        GROUP BY bulk_mail_address_key(r.email)
        HAVING COUNT(DISTINCT r.group_id) > 1 OR COUNT(DISTINCT r.email) > 1) THEN 'overlapping_groups'
      ELSE NULL END AS reason
    FROM bulk_mail_batches b
    JOIN tenants t ON t.id = b.tenant_id
    JOIN users u ON (u.tenant_id,u.id) = (b.tenant_id,b.actor_id)
    LEFT JOIN subscriptions s ON s.tenant_id = b.tenant_id
    WHERE b.id = ${key.batchId}::uuid AND b.tenant_id = ${key.tenantId}::uuid`;
  if (!check) throw new Error('Bulk batch unavailable');
  return check;
}

@Injectable()
export class BulkMailProcessor implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BulkMailProcessor.name);
  private timer?: ReturnType<typeof setInterval>;
  private running = false;

  constructor(private readonly prisma: PrismaService, private readonly provider: MockBulkMailProvider) {}

  onModuleInit() {
    if (!isBulkMailMockEnabled() || process.env.MAIL_JOB_PROCESSOR_ENABLED === 'false') return;
    this.timer = setInterval(() => {
      void this.processDueGroups().catch(() => this.logger.error('Bulk mock processing failed'));
    }, 1_000);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async processDueGroups(maxGroups = 20) {
    if (!isBulkMailMockEnabled() || this.running) return 0;
    this.running = true;
    let processed = 0;
    try {
      while (processed < maxGroups && isBulkMailMockEnabled()) {
        const claim = await this.prisma.$transaction(tx => this.claimNext(tx));
        if (!claim) break;
        if (claim !== 'settled') await this.dispatch(claim);
        processed++;
      }
      return processed;
    } finally {
      this.running = false;
    }
  }

  private async claimNext(tx: Tx): Promise<Claim | 'settled' | null> {
    // Every worker and the stop endpoint lock the batch first. Earlier queued
    // retries and in-flight groups block later positions, even across processes.
    const [key] = await tx.$queryRaw<Array<GroupKey & { now: Date }>>`
      SELECT b.tenant_id AS "tenantId", b.id AS "batchId", g.id AS "groupId", statement_timestamp() AT TIME ZONE 'UTC' AS now
      FROM bulk_mail_batches b JOIN bulk_mail_groups g ON (g.tenant_id,g.batch_id) = (b.tenant_id,b.id)
      WHERE b.delivery_mode = 'mock' AND ((b.stopped_at IS NULL AND g.status = 'queued'
          AND (g.scheduled_at IS NULL OR g.scheduled_at <= (statement_timestamp() AT TIME ZONE 'UTC')))
        OR (g.status = 'processing' AND g.claimed_at < (statement_timestamp() AT TIME ZONE 'UTC') - INTERVAL '60 seconds'))
        AND NOT EXISTS (SELECT 1 FROM bulk_mail_groups earlier WHERE earlier.batch_id = b.id
          AND earlier.position < g.position AND earlier.status IN ('processing','queued'))
      ORDER BY b.created_at, b.id, g.position LIMIT 1 FOR UPDATE OF b SKIP LOCKED`;
    if (!key) return null;
    const where = { id: key.groupId, tenantId: key.tenantId, batchId: key.batchId };
    const group = await tx.bulkMailGroup.findFirstOrThrow({ where });
    const targets = await groupTargets(tx, key);
    const now = key.now;
    if (group.status === 'processing') {
      // Only claims still stale after winning the batch lock may be recovered.
      const expired = await tx.bulkMailGroup.updateMany({ where: {
        ...where, status: 'processing', claimedAt: { lt: new Date(now.getTime() - 60_000) },
      }, data: { status: 'delivery_unknown' } });
      if (!expired.count) return null;
      const attempts = await tx.bulkMailAttempt.findMany({
        where: { groupId: key.groupId, tenantId: key.tenantId, status: 'processing' }, select: { id: true },
      });
      for (const attempt of attempts) {
        await tx.bulkMailAttempt.update({ where: { id: attempt.id, tenantId: key.tenantId }, data: {
          status: 'delivery_unknown', completedAt: now,
          results: resultsFor(attempt.id, targets, 'delivery_unknown', [], 'stale_claim'),
        } });
      }
      await stopRemaining(tx, key, now);
      return 'settled';
    }
    const claimed = await tx.bulkMailGroup.updateMany({ where: {
      ...where, status: 'queued', batch: { stoppedAt: null },
      OR: [{ scheduledAt: null }, { scheduledAt: { lte: now } }],
    }, data: { status: 'processing', claimedAt: now, scheduledAt: null } });
    if (!claimed.count) return null;
    const quota = await checkMockMailQuota(tx, targets.length, BULK_MAIL_GROUP_CAPACITY);
    if (!quota.admitted) {
      const latest = await tx.bulkMailAttempt.findFirst({ where: { tenantId: key.tenantId, groupId: key.groupId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { id: true, status: true } });
      const attemptId = latest?.status === 'deferred' ? latest.id : randomUUID();
      const data = { completedAt: quota.now, results: resultsFor(attemptId, targets, 'deferred', [], quota.reason) };
      if (latest?.status === 'deferred') {
        await tx.bulkMailAttempt.update({ where: { id: attemptId, tenantId: key.tenantId }, data });
      } else {
        await tx.bulkMailAttempt.create({ data: {
          id: attemptId, tenantId: key.tenantId, groupId: key.groupId, targetCount: targets.length,
          status: 'deferred', createdAt: quota.now, ...data,
        } });
      }
      await tx.bulkMailGroup.update({ where, data: { status: 'queued', scheduledAt: quota.scheduledAt, claimedAt: null } });
      return 'settled';
    }
    const admitted = await sizePendingGroup(tx, key, targets, quota.addressCount, group.retryCount, quota.now);
    if (!admitted) return 'settled';
    const attemptId = randomUUID();
    await tx.bulkMailAttempt.create({ data: {
      id: attemptId, tenantId: key.tenantId, groupId: key.groupId,
      status: 'processing', targetCount: admitted.length, createdAt: quota.now, quotaReservedAt: quota.now,
      results: resultsFor(attemptId, admitted, 'pending'),
    } });
    return { ...key, attemptId, reservedAt: quota.now };
  }

  private async dispatch(claim: Claim) {
    await this.prisma.$transaction(async tx => {
      const { groupId, tenantId, batchId, attemptId } = claim;
      await tx.$queryRaw`SELECT id FROM bulk_mail_batches
        WHERE id = ${batchId}::uuid AND tenant_id = ${tenantId}::uuid FOR UPDATE`;
      const group = await tx.bulkMailGroup.findFirst({
        where: { id: groupId, batchId, tenantId, status: 'processing', attempts: { some: { id: attemptId, status: 'processing' } } },
        include: { batch: { select: { subject: true, body: true } } },
      });
      if (!group) return;
      const targets = await groupTargets(tx, claim);
      const bcc = targets.map(row => row.email);
      const check = await checkBulkEligibility(tx, claim);
      const reason = check.reason
        ?? (!isBulkMailMockEnabled() ? 'environment_blocked' : null)
        ?? (bcc.length === 0 || bcc.length > BULK_MAIL_GROUP_CAPACITY || bcc.some(email => !isEmail(email))
          ? 'invalid_group' : null);
      const where = { id: groupId, batchId, tenantId };
      const now = check.now;
      if (reason) {
        await tx.bulkMailAttempt.update({ where: { id: attemptId, tenantId }, data: {
          status: 'not_submitted', completedAt: now, quotaReservedAt: null,
          results: resultsFor(attemptId, targets, 'not_submitted', [], reason),
        } });
        await tx.bulkMailGroup.update({ where, data: { status: 'stopped' } });
        await stopRemaining(tx, claim, now);
        return;
      }
      if (now >= nextMockQuotaMinute(claim.reservedAt)) {
        await tx.bulkMailAttempt.update({ where: { id: attemptId, tenantId }, data: {
          status: 'deferred', completedAt: now, quotaReservedAt: null,
          results: resultsFor(attemptId, targets, 'deferred', [], 'mock_quota_window_changed'),
        } });
        await tx.bulkMailGroup.update({ where, data: { status: 'queued', scheduledAt: now, claimedAt: null } });
        return;
      }

      // This transaction only calls the synchronous in-memory mock. Provider
      // outcomes and group transitions commit together. On commit failure, the
      // previously persisted processing attempt is recovered as unknown, never replayed.
      const input = { ...group.batch, attemptId, messageId: createAttemptMessageId(attemptId, 'bulk.mock.invalid'), bcc };
      let receipt: MockBulkReceipt | undefined;
      try {
        receipt = this.provider.submit(input);
      } catch {
        // A thrown call has no authoritative per-address receipt.
      }
      const outcome = classifyMockBulkReceipt(input, receipt);
      const accepted = ['accepted', 'partial', 'suppressed'].includes(outcome);
      const retry = outcome === 'temporary_rejection' && group.retryCount < bulkRetryDelays.length;
      const rejected = outcome === 'temporary_rejection' || outcome === 'permanent_rejection';
      await tx.bulkMailAttempt.update({ where: { id: attemptId, tenantId }, data: {
        status: outcome, completedAt: now, providerCallClosedAt: receipt ? now : null,
        acceptedCount: accepted ? receipt!.accepted.length : 0,
        suppressedCount: accepted ? receipt!.suppressed.length : 0,
        results: resultsFor(attemptId, targets, accepted ? 'accepted' : outcome, accepted ? receipt!.suppressed : []),
      } });
      await tx.bulkMailGroup.update({ where, data: {
        status: retry ? 'queued' : rejected ? 'failed' : outcome,
        scheduledAt: retry ? new Date(now.getTime() + bulkRetryDelays[group.retryCount]) : null,
        retryCount: retry ? { increment: 1 } : undefined,
        claimedAt: retry ? null : group.claimedAt,
      } });
      if (outcome === 'delivery_unknown') await stopRemaining(tx, claim, now);
    });
  }
}
