import { Prisma } from '@prisma/client';
import { AuthenticatedUserResponse } from '../auth/auth.types';
import { ListScanEventsDto } from './dto';

type ActionQuery = Pick<ListScanEventsDto, 'created_from' | 'created_to' | 'status'> & { action: 'entry' | 'exit' };
export type HistoryCursor = { createdAt: Date; id: string };

// Match the displayed device action before keyset pagination or the CSV limit.
// Use the requesting resource's own timestamps, status and sort keys.
export async function actionFilteredIds(
  tx: Prisma.TransactionClient,
  resource: 'scan' | 'mail',
  user: AuthenticatedUserResponse,
  locationId: string | undefined,
  query: ActionQuery,
  take: number,
  cursor?: HistoryCursor | null,
) {
  const mail = resource === 'mail';
  const row = mail ? Prisma.sql`m` : Prisma.sql`e`;
  // Look up each candidate mail's single device by PK before evaluating its adjustments.
  // The lateral limit also avoids rescanning every device at the location for every job.
  const source = mail
    ? Prisma.sql`mail_jobs m JOIN LATERAL (
        SELECT id, action, canceled_at, tenant_id, location_id
        FROM scan_events WHERE id = m.scan_event_id LIMIT 1
      ) e ON e.tenant_id = m.tenant_id AND e.location_id = m.location_id`
    : Prisma.sql`scan_events e`;
  const conditions = [
    Prisma.sql`${row}.tenant_id = ${user.tenant_id}::uuid`,
    Prisma.sql`e.canceled_at IS NULL`,
    Prisma.sql`(SELECT j.status FROM mail_jobs j
      WHERE j.scan_event_id = e.id AND j.tenant_id = e.tenant_id
      ORDER BY j.created_at DESC, j.id DESC LIMIT 1) IS DISTINCT FROM 'canceled'`,
    Prisma.sql`COALESCE((SELECT a.action FROM scan_adjustments a
      WHERE a.tenant_id = e.tenant_id AND a.scan_event_id = e.id AND a.kind = 'replace_action'
      ORDER BY a.version DESC LIMIT 1), e.action) = ${query.action}`,
  ];
  if (locationId) conditions.push(Prisma.sql`${row}.location_id = ${locationId}::uuid`);
  if (user.role !== 'tenant_manager') conditions.push(Prisma.sql`EXISTS (
    SELECT 1 FROM operator_location_assignments a WHERE a.tenant_id = e.tenant_id
      AND a.location_id = e.location_id AND a.operator_id = ${user.user_id}::uuid)`);
  if (query.created_from) conditions.push(Prisma.sql`${row}.created_at >= ${new Date(query.created_from)}`);
  if (query.created_to) conditions.push(Prisma.sql`${row}.created_at <= ${new Date(query.created_to)}`);
  if (query.status) conditions.push(mail ? Prisma.sql`m.status = ${query.status}` : Prisma.sql`EXISTS (
    SELECT 1 FROM mail_jobs j WHERE j.scan_event_id = e.id AND j.tenant_id = e.tenant_id AND j.status = ${query.status})`);
  if (cursor) conditions.push(Prisma.sql`(${row}.created_at, ${row}.id) < (${cursor.createdAt}, ${cursor.id}::uuid)`);

  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT ${row}.id FROM ${source} WHERE ${Prisma.join(conditions, ' AND ')}
    ORDER BY ${row}.created_at DESC, ${row}.id DESC LIMIT ${take}`;
  return rows.map(({ id }) => id);
}
