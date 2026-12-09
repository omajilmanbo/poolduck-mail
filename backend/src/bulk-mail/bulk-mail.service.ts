import {
  BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, NotFoundException, ServiceUnavailableException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { isEmail, isUUID } from 'class-validator';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { AuthenticatedUserResponse } from '../auth/auth.types';
import { LocationAccessService } from '../location-access/location-access.service';
import { PrismaService } from '../prisma.service';
import { initialMockGroupCapacity } from '../mail-jobs/mock-mail-quota';
import { BULK_MAIL_GROUP_CAPACITY, isBulkMailMockEnabled, isBulkMailWorkspaceEnabled } from './bulk-mail-mode';
import { BulkMailPreviewDto } from './dto';
import { matchesStagingBulkSelection, parseStagingBulkScope, readStagingBulkConfig, stagingBulkRouteKey, StagingBulkScope } from './staging-bulk-config';

type Actor = AuthenticatedUserResponse;
type Tx = Prisma.TransactionClient;
type StagingConfig = NonNullable<ReturnType<typeof readStagingBulkConfig>>;
type DeliveryMode = 'mock' | 'staging_oci';
type Snapshot = {
  personId: string; personName: string; locationId: string; locationName: string; email: string;
};
type Preview = BulkMailPreviewDto & { id: string; expiresAt: number; snapshotHash: string; deliveryMode?: DeliveryMode };
const previewLifetime = 15 * 60 * 1000;
const pageSize = 25;

function previewChanged() {
  return new ConflictException({ code: 'BULK_SELECTION_CHANGED', message: '请重新核对收件人和内容。' });
}

function recordMissing() {
  return new NotFoundException({ code: 'BULK_RECORD_NOT_FOUND', message: '找不到这条发送记录。' });
}

// Derive separate signatures for the visible token and the private address/name snapshot.
function signature(user: Actor, purpose: string, payload: string) {
  const key = process.env.JWT_SECRET;
  if (!key) throw new ServiceUnavailableException('群发预览暂不可用。');
  return createHmac('sha256', key)
    .update(JSON.stringify(['bulk-mail-v1', purpose, user.tenant_id, user.user_id, user.role, payload]))
    .digest('base64url');
}

function sealPreview(user: Actor, preview: Preview) {
  const payload = deflateRawSync(JSON.stringify(preview)).toString('base64url');
  // A pre-ADR-032 backend rejects this three-part token. It cannot silently
  // create a mock batch from a preview that described a real submission.
  const token = preview.deliveryMode === 'staging_oci'
    ? 'oci.' + payload + '.' + signature(user, 'preview-oci', payload)
    : payload + '.' + signature(user, 'preview', payload);
  // Express accepts at most 100 KiB per JSON request. Every preview we return must fit its confirmation.
  if (Buffer.byteLength(JSON.stringify({ preview_id: token, delivery_mode: preview.deliveryMode })) > 100 * 1024) {
    throw new BadRequestException('本次选择和正文超过单次请求大小。');
  }
  return token;
}

function openPreview(user: Actor, token: string): Preview {
  const real = token.startsWith('oci.');
  const [payload, mac, extra] = (real ? token.slice(4) : token).split('.');
  if (!payload || !mac || extra !== undefined) throw previewChanged();
  const expected = Buffer.from(signature(user, real ? 'preview-oci' : 'preview', payload));
  const actual = Buffer.from(mac);
  if (actual.length !== expected.length || !timingSafeEqual(expected, actual)) throw previewChanged();
  try {
    const preview: Preview = JSON.parse(inflateRawSync(Buffer.from(payload, 'base64url'), { maxOutputLength: 256 * 1024 }).toString());
    if ((preview.deliveryMode ?? 'mock') !== (real ? 'staging_oci' : 'mock')) throw previewChanged();
    return preview;
  } catch {
    throw previewChanged();
  }
}

function readCursor(cursor?: string): Prisma.BulkMailBatchWhereInput {
  if (cursor === undefined) return {};
  try {
    const [iso, id] = JSON.parse(Buffer.from(cursor, 'base64url').toString());
    const createdAt = new Date(iso);
    if (typeof iso !== 'string' || createdAt.toISOString() !== iso || !isUUID(id)) throw new Error();
    return { OR: [{ createdAt: { lt: createdAt } }, { createdAt, id: { lt: id } }] };
  } catch {
    throw new BadRequestException({ code: 'INVALID_CURSOR', message: '分页标识无效。' });
  }
}

function masked(email: string) {
  const [local, domain] = email.split('@');
  if (!domain || !local) return '***';
  return local.length === 1 ? '*@' + domain : local[0] + '***' + local.at(-1) + '@' + domain;
}

function belongsToActor(scope: StagingBulkScope, user: Actor) {
  return scope.tenantId === user.tenant_id && scope.actorId === user.user_id;
}

function recipientScopeFor(user: Actor) {
  if (process.env.APP_ENV !== 'staging' || process.env.STAGING_BULK_OCI_ENABLED !== 'true') return null;
  try {
    const scope = parseStagingBulkScope(process.env.STAGING_BULK_OCI_SCOPE);
    return belongsToActor(scope, user) ? scope : null;
  } catch {
    // A broken delivery configuration cannot remove access to the authorized directory.
    return null;
  }
}

function stagingConfigFor(user: Actor) {
  try {
    const config = readStagingBulkConfig();
    return config && belongsToActor(config, user) ? config : null;
  } catch {
    throw new ServiceUnavailableException('群发投递配置暂不可用。');
  }
}

function snapshotHash(user: Actor, people: Snapshot[], routeKey: string | null) {
  return signature(user, routeKey ? 'snapshot-oci:' + routeKey : 'snapshot', JSON.stringify(people));
}

function deliveryModeFor(route: StagingBulkScope | null): DeliveryMode | undefined {
  if (route) return 'staging_oci';
  return isBulkMailMockEnabled() ? 'mock' : undefined;
}

@Injectable()
export class BulkMailService {
  constructor(private readonly prisma: PrismaService, private readonly access: LocationAccessService) {}

  private assertEnabled(user: Actor) {
    if (!isBulkMailWorkspaceEnabled()) throw new NotFoundException();
    if (!['tenant_manager', 'operator'].includes(user.role)) throw new ForbiddenException();
  }

  async recipients(user: Actor) {
    this.assertEnabled(user);
    const route = recipientScopeFor(user);
    const rows = await this.transaction(tx => tx.location.findMany({
      where: this.access.locationWhere(user, { status: 'active', deletedAt: null, ...(route && { id: route.locationId }) }),
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      select: { id: true, name: true, personMappings: {
        where: { tenantId: user.tenant_id, status: 'active', deletedAt: null,
          ...(route && { id: { in: route.recipients.map(p => p.personId) } }) },
        orderBy: [{ personName: 'asc' }, { id: 'asc' }], select: { id: true, personName: true },
      } },
    }));
    return { delivery_mode: deliveryModeFor(route), locations: rows.map(row => ({
      id: row.id, name: row.name, people: row.personMappings.map(p => ({ id: p.id, name: p.personName })),
    })) };
  }

  async preview(user: Actor, draft: BulkMailPreviewDto) {
    this.assertEnabled(user);
    if (!draft.subject.trim() || !draft.body.trim() || /[\r\n\u2028\u2029]/u.test(draft.subject)
        || draft.subject.includes('\0') || draft.body.includes('\0') || [...draft.subject].length > 255) {
      throw new BadRequestException('请填写单行标题与纯文本正文。');
    }
    const route = stagingConfigFor(user);
    const delivery_mode = deliveryModeFor(route);
    if (!delivery_mode) throw new ForbiddenException({ code: 'BULK_DELIVERY_UNAVAILABLE', message: '当前账号未配置群发投递通道。' });
    const { people, routeKey } = await this.transaction(async tx => {
      await this.currentActor(tx, user);
      return this.snapshot(tx, user, draft.person_ids, draft.subject, route);
    });
    const locations = new Map<string, { id: string; name: string; count: number }>();
    for (const person of people) {
      const site = locations.get(person.locationId) ?? { id: person.locationId, name: person.locationName, count: 0 };
      site.count++;
      locations.set(site.id, site);
    }
    const preview_id = sealPreview(user, {
      ...draft, id: randomUUID(), expiresAt: Date.now() + previewLifetime,
      deliveryMode: delivery_mode, snapshotHash: snapshotHash(user, people, routeKey),
    });
    return {
      preview_id, delivery_mode, subject: draft.subject, body: draft.body, locations: [...locations.values()],
      person_count: people.length, address_count: new Set(people.map(p => p.email)).size,
    };
  }

  async confirm(user: Actor, token: string, acknowledgedMode?: DeliveryMode) {
    this.assertEnabled(user);
    const preview = openPreview(user, token);
    const deliveryMode = preview.deliveryMode ?? 'mock';
    if (deliveryMode !== (acknowledgedMode ?? 'mock')) throw previewChanged();
    return this.transaction(async tx => {
      await this.currentActor(tx, user);
      const scope = await this.recordScope(tx, user);
      const existing = await tx.bulkMailBatch.findFirst({ where: { ...scope, id: preview.id }, select: { id: true } });
      const result = (id: string) => acknowledgedMode ? { id, delivery_mode: deliveryMode } : { id };
      if (existing) return result(existing.id);
      if (Date.now() >= preview.expiresAt) throw previewChanged();
      const route = stagingConfigFor(user);
      if (deliveryMode !== deliveryModeFor(route)) throw previewChanged();
      const { people, routeKey } = await this.snapshot(tx, user, preview.person_ids, preview.subject, route);
      if (snapshotHash(user, people, routeKey) !== preview.snapshotHash) throw previewChanged();
      await this.createBatch(tx, user, preview, people, routeKey);
      return result(preview.id);
    }, 'Serializable');
  }

  private async currentActor(tx: Tx, user: Actor) {
    const current = await tx.user.findFirst({ where: { id: user.user_id, tenantId: user.tenant_id,
      status: 'active', role: user.role, mustChangePassword: false }, select: { id: true } });
    if (!current) throw new ForbiddenException();
  }

  private async snapshot(tx: Tx, user: Actor, ids: string[], subject: string, route: StagingConfig | null) {
    const tenantId = user.tenant_id;
    const now = new Date();
    const subscription = await tx.subscription.findFirst({
      where: { tenantId, status: { in: ['trial', 'active'] }, startAt: { lte: now }, endAt: { gt: now },
        tenant: { is: { status: 'active' } } }, select: { tenantId: true },
    });
    if (!subscription) throw new ForbiddenException({ code: 'SUBSCRIPTION_NOT_SENDABLE', message: '订阅不允许发送。' });
    const rows = await tx.personMapping.findMany({
      where: { tenantId, id: { in: ids }, status: 'active', deletedAt: null,
        location: { is: this.access.locationWhere(user, { status: 'active', deletedAt: null }) } },
      orderBy: { id: 'asc' }, select: { id: true, personName: true, email: true, locationId: true,
        location: { select: { name: true } } },
    });
    if (!ids.length || rows.length !== ids.length) throw previewChanged();
    const consents = await tx.bulkMailConsent.findMany({
      where: { tenantId, personId: { in: route ? route.recipients.map(p => p.personId) : ids } },
      select: { personId: true, locationId: true, email: true, ...(route && { stagingGrantKey: true }) },
    });
    const byPerson = new Map(consents.map(row => [row.personId, row]));
    const people = rows.map(row => {
      const normalized = row.email.trim().toLowerCase();
      const email = route ? row.email : normalized;
      const consent = byPerson.get(row.id);
      if (!isEmail(email) || consent?.locationId !== row.locationId || consent.email !== normalized) throw previewChanged();
      return { personId: row.id, personName: row.personName, locationId: row.locationId, locationName: row.location.name, email };
    });
    let routeKey: string | null = null;
    if (route) {
      const marker = consents[0]?.stagingGrantKey;
      if (!marker || consents.length !== route.recipients.length || !route.recipients.every(p => {
        const consent = byPerson.get(p.personId);
        return consent?.locationId === route.locationId && consent.stagingGrantKey === marker
          && consent.email === p.email.toLowerCase();
      })) throw previewChanged();
      routeKey = stagingBulkRouteKey(route, marker);
      if (!routeKey || !matchesStagingBulkSelection(route, { tenantId, actorId: user.user_id, subject, people })) throw previewChanged();
    }
    const addresses = [...new Set(people.map(person => person.email.toLowerCase()))];
    const optedOut = await tx.$queryRaw<{ blocked: number }[]>`
      SELECT 1 AS blocked FROM bulk_mail_opt_outs
      WHERE tenant_id = ${tenantId}::uuid AND bulk_mail_address_key(email) IN (${Prisma.join(addresses)})
      LIMIT 1`;
    if (optedOut.length) throw previewChanged();
    return { people, routeKey };
  }

  private async createBatch(tx: Tx, user: Actor, preview: Preview, people: Snapshot[], routeKey: string | null) {
    const tenantId = user.tenant_id;
    const batchId = preview.id;
    const emails = [...new Set(people.map(p => p.email))].sort();
    const capacity = routeKey ? emails.length : await initialMockGroupCapacity(tx, BULK_MAIL_GROUP_CAPACITY);
    const groups = Array.from({ length: Math.ceil(emails.length / capacity) }, (_, position) => ({
      tenantId, batchId, id: randomUUID(), position, ...(routeKey && { status: 'oci_queued' }),
    }));
    const groupForAddress = new Map(emails.map((email, i) => [email, groups[Math.floor(i / capacity)].id]));
    await tx.bulkMailBatch.create({ data: { tenantId, id: batchId, actorId: user.user_id,
      subject: preview.subject, body: preview.body, ...(routeKey && { deliveryMode: 'oci', routeKey }) }, select: { id: true } });
    await tx.bulkMailGroup.createMany({ data: groups });
    await tx.bulkMailRecipient.createMany({
      data: people.map(person => ({ tenantId, batchId, groupId: groupForAddress.get(person.email)!, ...person })),
    });
    await tx.auditLog.create({ data: {
      tenantId, actorUserId: user.user_id, action: 'bulk_mail.confirm', resourceType: 'bulk_mail_batch',
      resourceId: batchId, result: 'success', metadataJson: { people: people.length, addresses: emails.length },
    } });
  }

  // Each request uses one authorization snapshot. A competing confirmation can win the
  // unique batch ID or serialization race; reading afresh then returns that same batch.
  private async transaction<T>(
    operation: (tx: Tx) => Promise<T>, isolationLevel: 'RepeatableRead' | 'Serializable' = 'RepeatableRead',
  ): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.prisma.$transaction(operation, { isolationLevel });
      } catch (error) {
        if (error instanceof HttpException) throw error;
        const known = error instanceof Prisma.PrismaClientKnownRequestError ? error : undefined;
        const adapter = known?.meta?.driverAdapterError as { cause?: { originalCode?: string } } | undefined;
        // PrismaPg wraps PostgreSQL serialization failures from raw row locks in P2010.
        const lockConflict = known?.code === 'P2010' && adapter?.cause?.originalCode === '40001';
        if (!lockConflict && (!known || !['P2034', 'P2002'].includes(known.code))) {
          // Driver diagnostics may contain query arguments (addresses or message text).
          throw new ServiceUnavailableException('无法读取或保存群发数据，请稍后重试。');
        }
        if (attempt >= 3) throw new ConflictException('请重试本次请求。');
      }
    }
  }

  private async recordScope(tx: Tx, user: Actor): Promise<Prisma.BulkMailBatchWhereInput> {
    if (user.role === 'tenant_manager') return { tenantId: user.tenant_id };
    const sites = await tx.location.findMany({ where: this.access.locationWhere(user, {}, true), select: { id: true } });
    return { tenantId: user.tenant_id, actorId: user.user_id,
      recipients: { every: { locationId: { in: sites.map(site => site.id) } } } };
  }

  async records(user: Actor, cursor?: string) {
    this.assertEnabled(user);
    const boundary = readCursor(cursor);
    return this.transaction(async tx => {
      const scope = await this.recordScope(tx, user);
      const rows = await tx.bulkMailBatch.findMany({
        where: { ...scope, ...boundary }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: pageSize + 1, select: {
          id: true, createdAt: true, deliveryMode: true, stoppedAt: true, eligibilityLossReason: true,
          _count: { select: { groups: { where: { status: { in: ['queued', 'processing', 'oci_queued', 'oci_processing'] } } } } },
        },
      });
      const records = rows.slice(0, pageSize).map(row => ({
        id: row.id, created_at: row.createdAt.toISOString(), delivery_mode: row.deliveryMode === 'oci' ? 'staging_oci' : 'mock',
        can_stop: row.stoppedAt === null && row.eligibilityLossReason === null && row._count.groups > 0,
      }));
      const last = records.at(-1);
      const next = last && rows.length > pageSize ? Buffer.from(JSON.stringify([last.created_at, last.id])).toString('base64url') : null;
      return { records, next_cursor: next };
    });
  }

  async content(user: Actor, id: string) {
    this.assertEnabled(user);
    return this.transaction(async tx => {
      const row = await tx.bulkMailBatch.findFirst({
        where: { ...await this.recordScope(tx, user), id }, select: { subject: true, body: true },
      });
      if (!row) throw recordMissing();
      return row;
    });
  }

  async recipientsDetail(user: Actor, id: string) {
    this.assertEnabled(user);
    return this.transaction(async tx => {
      const row = await tx.bulkMailBatch.findFirst({
        where: { ...await this.recordScope(tx, user), id }, select: { recipients: {
          orderBy: [{ locationName: 'asc' }, { personName: 'asc' }, { personId: 'asc' }], select: {
            locationName: true, locationId: true, personId: true, personName: true, email: true,
          },
        } },
      });
      if (!row) throw recordMissing();
      const counts = new Map<string, number>();
      for (const p of row.recipients) counts.set(p.email, (counts.get(p.email) ?? 0) + 1);
      const locations = new Map<string, { id: string; name: string;
        people: { id: string; name: string; email_masked: string; shared: boolean }[] }>();
      for (const p of row.recipients) {
        const site = locations.get(p.locationId) ?? { id: p.locationId, name: p.locationName, people: [] };
        site.people.push({ id: p.personId, name: p.personName, email_masked: masked(p.email), shared: counts.get(p.email)! > 1 });
        locations.set(site.id, site);
      }
      return { locations: [...locations.values()] };
    });
  }

  async stop(user: Actor, id: string) {
    this.assertEnabled(user);
    return this.transaction(async tx => {
      await this.currentActor(tx, user);
      const row = await tx.bulkMailBatch.findFirst({
        where: { ...await this.recordScope(tx, user), id }, select: { id: true },
      });
      if (!row) throw recordMissing();
      const tenantId = user.tenant_id;
      await tx.$queryRaw`SELECT id FROM bulk_mail_batches WHERE id = ${id}::uuid AND tenant_id = ${tenantId}::uuid FOR UPDATE`;
      // The serializable authorization snapshot may have seen a processing group
      // before the worker committed a retry. Lock any group seen in-flight so a
      // changed row forces a fresh snapshot and a new permission check.
      await tx.$queryRaw`SELECT id FROM bulk_mail_groups WHERE batch_id = ${id}::uuid
        AND tenant_id = ${tenantId}::uuid AND status IN ('processing','oci_processing') FOR UPDATE`;
      const changed = await tx.bulkMailBatch.updateMany({ where: { id, tenantId, stoppedAt: null }, data: { stoppedAt: new Date() } });
      await tx.bulkMailGroup.updateMany({ where: { tenantId, batchId: id, status: { in: ['queued', 'oci_queued'] } },
        data: { status: 'canceled', scheduledAt: null } });
      if (changed.count) {
        await tx.auditLog.create({ data: { tenantId, actorUserId: user.user_id, action: 'bulk_mail.stop',
          resourceType: 'bulk_mail_batch', resourceId: id, result: 'success' } });
      }
      return { id };
    }, 'Serializable');
  }
}
