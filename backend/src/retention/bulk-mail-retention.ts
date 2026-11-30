import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

export const dueBulkBatches = Prisma.sql`
  FROM bulk_mail_batches b JOIN tenants t ON t.id = b.tenant_id
  WHERE t.status NOT IN ('pending_delete', 'staging_deleting', 'purged')
    AND b.created_at + interval '1 year' <= (clock_timestamp() AT TIME ZONE 'UTC')`;

export class BulkMailCleanupBlocked extends ConflictException {
  constructor() {
    super({ code: 'TENANT_PURGE_BULK_MAIL_UNSAFE', message: '群发清理条件尚未满足，请核对批次及调用状态后重试。' });
  }
}

// Both lifecycle callers own the tenant lock. Lock roots in the same order as
// eligibility changes, then check committed worker results in a new statement.
export async function purgeTenantBulkMail(tx: Prisma.TransactionClient, tenantId: string) {
  const [locked] = await tx.$queryRaw<Array<{ total: bigint }>>`
    SELECT count(*) AS total FROM (
      SELECT id FROM bulk_mail_batches WHERE tenant_id = ${tenantId}::uuid ORDER BY id FOR UPDATE
    ) roots`;
  const [guard] = await tx.$queryRaw<Array<{ unsafe: boolean }>>`
    SELECT EXISTS (SELECT FROM bulk_mail_batches b WHERE b.tenant_id = ${tenantId}::uuid
      AND (NOT bulk_mail_family_safe(b.tenant_id, b.id, true) OR NOT EXISTS (
        SELECT FROM subscriptions WHERE tenant_id = b.tenant_id AND status = 'suspended'))) AS unsafe`;
  if (guard.unsafe) throw new BulkMailCleanupBlocked();

  const where = { tenantId };
  const counts = {
    bulk_attempts: (await tx.bulkMailAttempt.deleteMany({ where })).count,
    bulk_recipients: (await tx.bulkMailRecipient.deleteMany({ where })).count,
    bulk_groups: (await tx.bulkMailGroup.deleteMany({ where })).count,
    bulk_batches: (await tx.bulkMailBatch.deleteMany({ where })).count,
    bulk_consents: (await tx.bulkMailConsent.deleteMany({ where })).count,
    bulk_opt_outs: (await tx.bulkMailOptOut.deleteMany({ where })).count,
    bulk_eligibility_fences: (await tx.bulkMailEligibilityFence.deleteMany({ where })).count,
  };
  if (counts.bulk_batches !== Number(locked.total)) throw new Error('TENANT_PURGE_BULK_COUNT_MISMATCH');
  return counts;
}
