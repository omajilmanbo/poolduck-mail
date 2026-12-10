import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { createAttemptMessageId } from '../mail-jobs/mail-message-id';
import { MailProviderConfig, parseMailProviderConfig } from '../mail-jobs/mail-provider.config';
import { checkOciPace } from '../mail-jobs/oci-mail-rate-limiter';
import { assertStagingMailEnvelope } from '../mail-jobs/staging-mail-egress';
import { PrismaService } from '../prisma.service';
import { bulkRetryDelays, checkBulkEligibility, groupTargets, stopRemaining } from './bulk-mail-processor.service';
import { OciBulkMailProvider } from './oci-bulk-mail.provider';

type Tx = Prisma.TransactionClient;
type Config = Extract<MailProviderConfig, { kind: 'oci_email_delivery_https' }>;
type Outcome = Awaited<ReturnType<OciBulkMailProvider['submit']>>;
type GroupKey = { tenantId: string; batchId: string; groupId: string };
type Candidate = GroupKey & {
  now: Date; status: string; subject: string; body: string;
};
type Invocation = GroupKey & {
  config: Config; attemptId: string; messageId: string; subject: string; body: string;
  targets: { id: string; email: string }[];
};

function activeConfig() {
  try {
    const config = parseMailProviderConfig(process.env);
    return config.kind === 'oci_email_delivery_https' ? config : null;
  } catch { return null; }
}

@Injectable()
export class OciBulkMailProcessor implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OciBulkMailProcessor.name);
  private timer?: ReturnType<typeof setInterval>;
  private running = false;

  constructor(private readonly prisma: PrismaService, private readonly provider: OciBulkMailProvider) {}

  onModuleInit() {
    if (process.env.APP_ENV !== 'staging' || process.env.MAIL_JOB_PROCESSOR_ENABLED === 'false') return;
    this.timer = setInterval(() => {
      void this.processDueGroups().catch(() => this.logger.error('OCI bulk processing failed'));
    }, 1_000);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async processDueGroups(maxGroups = 20) {
    if (process.env.APP_ENV !== 'staging' || this.running) return 0;
    this.running = true;
    let processed = 0;
    try {
      while (processed < maxGroups) {
        const claim = await this.prisma.$transaction(tx => this.claim(tx, activeConfig()));
        if (!claim) break;
        if (claim !== 'settled') await this.dispatch(claim);
        processed++;
      }
      return processed;
    } finally {
      this.running = false;
    }
  }

  // Claim and write-ahead invocation record commit together. Never invoke from
  // this transaction: a lost commit acknowledgement must not result in a send.
  private async claim(tx: Tx, config: Config | null): Promise<Invocation | 'settled' | null> {
    const [key] = await tx.$queryRaw<Candidate[]>`
      SELECT b.tenant_id AS "tenantId", b.id AS "batchId", g.id AS "groupId",
        b.subject, b.body, g.status,
        statement_timestamp() AT TIME ZONE 'UTC' AS now
      FROM bulk_mail_batches b JOIN bulk_mail_groups g ON (g.tenant_id,g.batch_id) = (b.tenant_id,b.id)
      WHERE b.delivery_mode = 'oci' AND (
        g.status = 'oci_queued'
        OR (g.status = 'global_oci_queued' AND (${config === null} OR b.stopped_at IS NOT NULL
          OR b.eligibility_loss_reason IS NOT NULL OR (
            (g.scheduled_at IS NULL OR g.scheduled_at <= (statement_timestamp() AT TIME ZONE 'UTC'))
            AND NOT EXISTS (SELECT 1 FROM bulk_mail_groups earlier
              WHERE (earlier.tenant_id,earlier.batch_id) = (g.tenant_id,g.batch_id)
              AND earlier.position < g.position AND earlier.status IN ('global_oci_processing','global_oci_queued')))))
        OR (g.status IN ('oci_processing','global_oci_processing') AND g.claimed_at <
          (statement_timestamp() AT TIME ZONE 'UTC') - INTERVAL '60 seconds'))
      ORDER BY b.created_at, b.id, g.position LIMIT 1 FOR UPDATE OF b SKIP LOCKED`;
    if (!key) return null;
    const where = { tenantId: key.tenantId, id: key.groupId, batchId: key.batchId };

    // Retired account-scoped groups are never converted to the global queue.
    if (key.status === 'oci_queued') {
      await stopRemaining(tx, key, key.now);
      return 'settled';
    }
    if (key.status === 'oci_processing' || key.status === 'global_oci_processing') {
      // A concurrent caller may have settled immediately before we got the lock.
      const stale = await tx.bulkMailGroup.updateMany({ where: { ...where, status: key.status,
        claimedAt: { lt: new Date(key.now.getTime() - 60_000) } }, data: { status: 'delivery_unknown' } });
      if (!stale.count) return null;
      const recipients = await groupTargets(tx, key);
      await tx.bulkMailAttempt.updateMany({
        where: { tenantId: key.tenantId, groupId: key.groupId, status: 'invoked' },
        data: { status: 'delivery_unknown', completedAt: key.now, errorCode: 'PROVIDER_OUTCOME_UNKNOWN',
          results: { targets: Object.fromEntries(recipients.map(r => [r.id, 'delivery_unknown'])) } },
      });
      await stopRemaining(tx, key, key.now);
      return 'settled';
    }
    const queued = await tx.bulkMailGroup.findFirst({ where: { ...where, status: 'global_oci_queued' },
      select: { scheduledAt: true } });
    if (!queued) return null;
    const check = await checkBulkEligibility(tx, key);
    if (!config || check.reason) {
      await stopRemaining(tx, key, key.now);
      return 'settled';
    }
    const outside = await tx.bulkMailRecipient.findFirst({
      where: { tenantId: key.tenantId, batchId: key.batchId, email: { notIn: [...config.egress.recipients] } },
      select: { id: true },
    });
    const targets = await groupTargets(tx, key);
    if (outside) {
      await stopRemaining(tx, key, key.now);
      return 'settled';
    }
    try {
      assertStagingMailEnvelope(config.egress, { to: [], cc: [], bcc: targets.map(t => t.email),
        subject: key.subject, body: key.body }, 'bulk');
    } catch {
      await stopRemaining(tx, key, key.now);
      return 'settled';
    }
    if (queued.scheduledAt && queued.scheduledAt > check.now) return null;
    // Requeue is permissible only after every actual previous call closed
    // with proof that the entire group had been rejected.
    const unsafe = await tx.bulkMailAttempt.findFirst({ where: { tenantId: key.tenantId, groupId: key.groupId,
      OR: [{ status: { not: 'temporary_rejection' } }, { providerCallClosedAt: null },
        { acceptedCount: { gt: 0 } }, { suppressedCount: { gt: 0 } }],
    }, select: { id: true } });
    if (unsafe) {
      await stopRemaining(tx, key, key.now);
      return 'settled';
    }
    const { now, scheduledAt } = await checkOciPace(tx);
    if (scheduledAt) {
      await tx.bulkMailGroup.update({ where, data: { scheduledAt } });
      return 'settled';
    }
    const attemptId = randomUUID();
    const messageId = createAttemptMessageId(attemptId, config.messageIdDomain);
    const won = await tx.bulkMailGroup.updateMany({ where: { ...where, status: 'global_oci_queued' },
      data: { status: 'global_oci_processing', scheduledAt: null, claimedAt: now } });
    if (!won.count) return null;
    await tx.bulkMailAttempt.create({ data: {
      id: attemptId, tenantId: key.tenantId, groupId: key.groupId, status: 'invoked',
      createdAt: now, providerInvokedAt: now, rfcMessageId: messageId, targetCount: targets.length,
      results: { targets: Object.fromEntries(targets.map(t => [t.id, 'pending'])) },
    } });
    return { ...key, config, targets, attemptId, messageId };
  }

  private async dispatch(claim: Invocation) {
    let result: Outcome;
    try {
      result = await this.provider.submit(claim.config, {
        attemptId: claim.attemptId, messageId: claim.messageId, subject: claim.subject, body: claim.body,
        bcc: claim.targets.map(row => row.email),
      });
    } catch {
      result = { status: 'delivery_unknown', errorCode: 'PROVIDER_OUTCOME_UNKNOWN', closed: false };
    }
    await this.prisma.$transaction(tx => this.settle(tx, claim, result));
  }

  private async settle(tx: Tx, claim: Invocation, result: Outcome) {
    const { tenantId, batchId, groupId, attemptId, targets } = claim;
    const [{ now }] = await tx.$queryRaw<{ now: Date }[]>`
      SELECT statement_timestamp() AT TIME ZONE 'UTC' AS now
      FROM bulk_mail_batches WHERE id = ${batchId}::uuid AND tenant_id = ${tenantId}::uuid FOR UPDATE`;
    const group = await tx.bulkMailGroup.findFirst({
      where: { id: groupId, tenantId, batchId, status: { in: ['global_oci_processing', 'delivery_unknown'] },
        attempts: { some: { id: attemptId, status: { in: ['invoked', 'delivery_unknown'] }, providerCallClosedAt: null } } },
      select: { status: true, retryCount: true, batch: { select: { stoppedAt: true, eligibilityLossReason: true } } },
    });
    if (!group) return;
    const delivered = 'targetStates' in result;
    const perTarget = delivered ? result.targetStates : targets.map(() => result.status);
    const closed = delivered || result.closed;
    const retry = result.status === 'temporary_rejection' && closed && group.status === 'global_oci_processing'
      && !group.batch.stoppedAt && !group.batch.eligibilityLossReason && group.retryCount < bulkRetryDelays.length;
    const rejected = result.status === 'temporary_rejection' || result.status === 'permanent_rejection';
    await tx.bulkMailAttempt.update({ where: { id: attemptId, tenantId }, data: {
      status: result.status, completedAt: now, providerCallClosedAt: closed ? now : null,
      acceptedCount: perTarget.filter(s => s === 'accepted').length,
      suppressedCount: perTarget.filter(s => s === 'suppressed').length,
      results: { targets: Object.fromEntries(targets.map((t, i) => [t.id, perTarget[i]])) },
      providerMessageId: delivered ? result.providerMessageId : null, envelopeId: delivered ? result.envelopeId : null,
      opcRequestId: result.opcRequestId, errorCode: delivered ? null : result.errorCode,
    } });
    let status: string = result.status;
    if (retry) status = 'global_oci_queued';
    else if (rejected) status = 'failed';
    else if (result.status === 'not_submitted') status = 'stopped';
    await tx.bulkMailGroup.update({ where: { id: groupId, tenantId, batchId }, data: {
      status, scheduledAt: retry ? new Date(now.getTime() + bulkRetryDelays[group.retryCount]) : null,
      retryCount: retry ? { increment: 1 } : undefined, claimedAt: retry ? null : undefined,
    } });
    if (result.status === 'delivery_unknown' || result.status === 'not_submitted') await stopRemaining(tx, claim, now);
  }
}
