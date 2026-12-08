import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { PlatformAuditService } from '../platform/platform-audit.service';
import { RecordRetentionService, RetentionOutcome } from './record-retention.service';
import { dueBulkBatches } from './bulk-mail-retention';

const INTERVAL_MS = 60_000;
const DEFAULT_BATCH_SIZE = 100;

export type RetentionRun = {
  scanFamilies: number;
  bulkFamilies: number;
  missingAdjustments: number;
  businessAudits: number;
  platformAudits: number;
  blocked: number;
  unsafeDueFamilies: number;
  scanBacklog: number;
  bulkBacklog: number;
  missingAdjustmentBacklog: number;
  unsafeBulkFamilies: number;
  businessAuditBacklog: number;
  platformAuditBacklog: number;
  oldestOverdueSeconds: number;
  failed: number;
};

@Injectable()
export class RecordRetentionSchedulerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RecordRetentionSchedulerService.name);
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  private batchSize = DEFAULT_BATCH_SIZE;

  constructor(
    private readonly prisma: PrismaService,
    private readonly retention: RecordRetentionService,
    private readonly audit: PlatformAuditService,
  ) {}

  onModuleInit() {
    if (process.env.RECORD_RETENTION_PROCESSOR_ENABLED !== 'true') return;
    if (process.env.APP_ENV !== 'production') {
      this.alert('WRONG_ENVIRONMENT');
      return;
    }
    if (process.env.NODE_ENV === 'test') return;
    const configured = Number(process.env.RECORD_RETENTION_BATCH_SIZE ?? DEFAULT_BATCH_SIZE);
    if (!Number.isInteger(configured) || configured < 1 || configured > DEFAULT_BATCH_SIZE) {
      this.alert('INVALID_BATCH_SIZE');
      return;
    }
    this.batchSize = configured;
    void this.runOnce().catch(() => this.alert('RUN_FAILED'));
    this.timer = setInterval(() => {
      void this.runOnce().catch(() => this.alert('RUN_FAILED'));
    }, INTERVAL_MS);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async runOnce(): Promise<RetentionRun> {
    if (process.env.APP_ENV !== 'production') throw new Error('RETENTION_PRODUCTION_ONLY');
    const summary: RetentionRun = { scanFamilies: 0, bulkFamilies: 0, missingAdjustments: 0, businessAudits: 0, platformAudits: 0,
      blocked: 0, unsafeDueFamilies: 0, scanBacklog: 0, businessAuditBacklog: 0,
      bulkBacklog: 0, missingAdjustmentBacklog: 0, unsafeBulkFamilies: 0,
      platformAuditBacklog: 0, oldestOverdueSeconds: 0, failed: 0 };
    if (this.running) return summary;
    this.running = true;
    try {
      const scans = await this.retention.dueScanFamilies(this.batchSize);
      for (const scan of scans) {
        try { this.count(summary, 'scanFamilies', await this.retention.purgeScanFamily(scan.tenantId, scan.id)); }
        catch { summary.failed += 1; this.alert('SCAN_FAMILY_FAILED'); break; }
      }
      const batches = await this.retention.dueBulkFamilies(this.batchSize);
      for (const batch of batches) {
        try { this.count(summary, 'bulkFamilies', await this.retention.purgeBulkFamily(batch.tenantId, batch.id)); }
        catch { summary.failed += 1; this.alert('BULK_FAMILY_FAILED'); break; }
      }
      const missingAdjustments = await this.retention.dueMissingAdjustments(this.batchSize);
      for (const adjustment of missingAdjustments) {
        try {
          this.count(summary, 'missingAdjustments', await this.retention.purgeMissingAdjustment(adjustment.tenantId, adjustment.id));
        } catch {
          summary.failed += 1;
          this.alert('MISSING_ADJUSTMENT_FAILED');
          break;
        }
      }
      const audits = await this.retention.dueBusinessAudits(this.batchSize);
      for (const row of audits) {
        try { this.count(summary, 'businessAudits', await this.retention.purgeBusinessAudit(row.id, row.tenantId)); }
        catch { summary.failed += 1; this.alert('BUSINESS_AUDIT_FAILED'); break; }
      }
      const platformAudits = await this.retention.duePlatformAudits(this.batchSize);
      for (const row of platformAudits) {
        try { this.count(summary, 'platformAudits', await this.retention.purgePlatformAudit(row.id, row.tenantId)); }
        catch { summary.failed += 1; this.alert('PLATFORM_AUDIT_FAILED'); break; }
      }
      const unsafe = await this.prisma.$queryRaw<Array<{ count: bigint }>>(Prisma.sql`
        SELECT count(*) AS count
        FROM scan_events s JOIN tenants t ON t.id = s.tenant_id
        WHERE s.created_at + INTERVAL '1 year' <= (clock_timestamp() AT TIME ZONE 'UTC')
          AND t.status NOT IN ('pending_delete', 'purged', 'staging_deleting')
          AND (EXISTS (SELECT 1 FROM mail_jobs j WHERE j.scan_event_id = s.id
            AND (j.tenant_id <> s.tenant_id
              OR j.status NOT IN ('sent', 'failed', 'canceled', 'delivery_unknown')
              OR (j.status = 'failed' AND j.scheduled_at IS NOT NULL)
              OR (j.status = 'delivery_unknown' AND NOT EXISTS (
                SELECT 1 FROM mail_delivery_attempts closed
                WHERE closed.mail_job_id = j.id AND closed.status = 'delivery_unknown'
                  AND closed.provider_call_closed_at IS NOT NULL))
              OR EXISTS (SELECT 1 FROM mail_delivery_attempts a
                WHERE a.mail_job_id = j.id
                  AND (a.tenant_id <> s.tenant_id OR a.completed_at IS NULL
                    OR (a.status = 'delivery_unknown' AND a.provider_call_closed_at IS NULL)))))
          OR EXISTS (SELECT 1 FROM scan_request_idempotency i
            WHERE (i.scan_event_id = s.id OR i.mail_job_id IN
              (SELECT id FROM mail_jobs WHERE scan_event_id = s.id))
              AND i.tenant_id <> s.tenant_id))
      `);
      summary.unsafeDueFamilies = Number(unsafe[0].count);
      const [bulk] = await this.prisma.$queryRaw<Array<{ total: bigint; unsafe: bigint; oldest: number }>>`
        SELECT count(*) AS total, count(*) FILTER (WHERE NOT bulk_mail_family_safe(b.tenant_id, b.id, false)) AS unsafe,
          coalesce(extract(epoch FROM ((clock_timestamp() AT TIME ZONE 'UTC') - min(b.created_at + interval '1 year'))), 0)::float8 AS oldest
        ${dueBulkBatches}`;
      summary.bulkBacklog = Number(bulk.total);
      summary.unsafeBulkFamilies = Number(bulk.unsafe);
      const backlog = await this.prisma.$queryRaw<Array<{
        scan_count: bigint; business_count: bigint; platform_count: bigint;
        oldest_seconds: number;
      }>>(Prisma.sql`
        SELECT
          (SELECT count(*) FROM scan_events s JOIN tenants t ON t.id = s.tenant_id
            WHERE s.created_at + INTERVAL '1 year' <= (clock_timestamp() AT TIME ZONE 'UTC')
              AND t.status NOT IN ('pending_delete', 'purged', 'staging_deleting')) AS scan_count,
          (SELECT count(*) FROM audit_logs a LEFT JOIN tenants t ON t.id = a.tenant_id
            WHERE a.created_at + INTERVAL '1 year' <= (clock_timestamp() AT TIME ZONE 'UTC')
              AND (t.id IS NULL OR t.status <> 'pending_delete')) AS business_count,
          (SELECT count(*) FROM platform_audit_logs a LEFT JOIN tenants t ON t.id = a.target_tenant_id
            WHERE a.created_at + INTERVAL '1 year' <= (clock_timestamp() AT TIME ZONE 'UTC')
              AND (t.id IS NULL OR t.status <> 'pending_delete')) AS platform_count,
          greatest(
            coalesce((SELECT extract(epoch FROM (clock_timestamp() AT TIME ZONE 'UTC')
              - min(s.created_at + INTERVAL '1 year')) FROM scan_events s
              JOIN tenants t ON t.id = s.tenant_id
              WHERE s.created_at + INTERVAL '1 year' <= (clock_timestamp() AT TIME ZONE 'UTC')
                AND t.status NOT IN ('pending_delete', 'purged', 'staging_deleting')), 0),
            coalesce((SELECT extract(epoch FROM (clock_timestamp() AT TIME ZONE 'UTC')
              - min(a.created_at + INTERVAL '1 year')) FROM audit_logs a
              LEFT JOIN tenants t ON t.id = a.tenant_id
              WHERE a.created_at + INTERVAL '1 year' <= (clock_timestamp() AT TIME ZONE 'UTC')
                AND (t.id IS NULL OR t.status <> 'pending_delete')), 0),
            coalesce((SELECT extract(epoch FROM (clock_timestamp() AT TIME ZONE 'UTC')
              - min(a.created_at + INTERVAL '1 year')) FROM platform_audit_logs a
              LEFT JOIN tenants t ON t.id = a.target_tenant_id
              WHERE a.created_at + INTERVAL '1 year' <= (clock_timestamp() AT TIME ZONE 'UTC')
                AND (t.id IS NULL OR t.status <> 'pending_delete')), 0)
          )::float8 AS oldest_seconds
      `);
      summary.scanBacklog = Number(backlog[0].scan_count);
      summary.businessAuditBacklog = Number(backlog[0].business_count);
      summary.platformAuditBacklog = Number(backlog[0].platform_count);
      const missing = await this.retention.missingAdjustmentBacklog();
      summary.missingAdjustmentBacklog = Number(missing.total);
      summary.oldestOverdueSeconds = Math.floor(Math.max(0, backlog[0].oldest_seconds, bulk.oldest, missing.oldest));
      if (summary.unsafeBulkFamilies > 0) this.alert('UNSAFE_BULK_FAMILY_OVERDUE');
      if (summary.unsafeDueFamilies > 0) this.alert('UNSAFE_MAIL_FAMILY_OVERDUE');
      if (summary.oldestOverdueSeconds > 900) this.alert('BACKLOG_OVERDUE');
      this.logger.log(JSON.stringify({ event: 'record_retention_metrics', ...summary }));
      if (summary.scanFamilies + summary.bulkFamilies + summary.missingAdjustments
        + summary.businessAudits + summary.platformAudits > 0 || summary.failed > 0) {
        const recorded = await this.audit.record({ action: 'platform.record_retention.run', resourceType: 'retention',
          resourceId: 'production', result: summary.failed > 0 ? 'failure' : 'success',
          metadata: { counts: {
            scan_families: summary.scanFamilies,
            bulk_families: summary.bulkFamilies,
            missing_adjustments: summary.missingAdjustments,
            business_audits: summary.businessAudits,
            platform_audits: summary.platformAudits,
            blocked: summary.blocked,
            unsafe_due_families: summary.unsafeDueFamilies,
            scan_backlog: summary.scanBacklog,
            bulk_backlog: summary.bulkBacklog,
            missing_adjustment_backlog: summary.missingAdjustmentBacklog,
            unsafe_bulk_families: summary.unsafeBulkFamilies,
            business_audit_backlog: summary.businessAuditBacklog,
            platform_audit_backlog: summary.platformAuditBacklog,
            oldest_overdue_seconds: summary.oldestOverdueSeconds,
            failed: summary.failed,
          } },
        });
        if (!recorded) this.alert('AUDIT_WRITE_FAILED');
      }
      return summary;
    } finally {
      this.running = false;
    }
  }

  private count(summary: RetentionRun,
    key: 'scanFamilies' | 'bulkFamilies' | 'missingAdjustments' | 'businessAudits' | 'platformAudits', outcome: RetentionOutcome) {
    if (outcome === 'deleted') summary[key] += 1;
    if (outcome === 'blocked') summary.blocked += 1;
  }

  private alert(reason: string) {
    this.logger.error(JSON.stringify({ event: 'record_retention_alert', reason }));
  }
}
