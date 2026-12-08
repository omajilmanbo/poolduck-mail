import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, ScanAdjustment } from '@prisma/client';
import { createHash } from 'node:crypto';
import { AuthenticatedUserResponse } from '../auth/auth.types';
import { LicenseService } from '../license/license.service';
import { LocationAccessService } from '../location-access/location-access.service';
import { PrismaService } from '../prisma.service';
import { InsertMissingScanDto, ListMissingScansDto, ReplaceScanActionDto } from './scan-adjustment.dto';

const BACKFILL_MS = 168 * 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const manualSelect = {
  id: true, action: true, occurredAt: true,
  location: { select: { locationCode: true, name: true } },
  personMapping: { select: { personCode: true, personName: true } },
} satisfies Prisma.ScanAdjustmentSelect;
type ManualRow = Prisma.ScanAdjustmentGetPayload<{ select: typeof manualSelect }>;
type AdjustmentInput = {
  location_id: string;
  person_code: string;
  action: 'entry' | 'exit';
  reason: string;
};
type Target = { kind: 'replace_action'; scanEventId: string; expectedVersion: number }
  | { kind: 'insert_missing_action'; occurredAt: Date };

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function notFound() {
  return new NotFoundException({
    code: 'SCAN_ADJUSTMENT_TARGET_NOT_FOUND',
    message: '扫码调整目标不存在或无权访问',
  });
}

@Injectable()
export class ScanAdjustmentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly license: LicenseService,
    private readonly access: LocationAccessService,
  ) {}

  replace(user: AuthenticatedUserResponse, scanEventId: string, dto: ReplaceScanActionDto, key?: string) {
    return this.append(user, dto, { kind: 'replace_action', scanEventId, expectedVersion: dto.expected_version }, key);
  }

  insert(user: AuthenticatedUserResponse, dto: InsertMissingScanDto, key?: string) {
    const occurredAt = new Date(dto.occurred_at);
    if (!Number.isFinite(occurredAt.getTime())) throw new BadRequestException({ code: 'SCAN_ADJUSTMENT_TIME_INVALID' });
    return this.append(user, dto, { kind: 'insert_missing_action', occurredAt }, key);
  }

  private async append(user: AuthenticatedUserResponse, dto: AdjustmentInput, target: Target, key?: string) {
    if (user.role !== 'tenant_manager') throw new ForbiddenException({ code: 'ROLE_FORBIDDEN' });
    const normalizedKey = key?.trim();
    if (!normalizedKey || !/^[!-~]{8,200}$/.test(normalizedKey)) {
      throw new BadRequestException({
        code: 'IDEMPOTENCY_KEY_INVALID', message: 'Idempotency-Key 必须为 8–200 位可见 ASCII 字符',
      });
    }
    const tenantId = user.tenant_id;
    const actorUserId = user.user_id;
    const idempotencyKeyHash = hash(normalizedKey);
    const scanEventId = target.kind === 'replace_action' ? target.scanEventId : null;
    return this.prisma.$transaction(async tx => {
      // Preserve the existing scan/cancel advisory lock ordering before touching tenant/resource rows.
      const replayLock = `scan-adjustment:${tenantId}:${actorUserId}:${idempotencyKeyHash}`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${replayLock}))`;
      const location = await tx.location.findFirst({
        where: { tenantId, locationCode: dto.location_id }, select: { id: true },
      });
      if (!location) throw notFound();
      const locationId = location.id;
      const person = await tx.personMapping.findFirst({
        where: { tenantId, locationId, personCode: dto.person_code }, select: { id: true },
      });
      if (!person) throw notFound();
      const personMappingId = person.id;
      const scope = { tenantId, locationId, personMappingId };
      const eventKey = scanEventId ? await tx.scanEvent.findFirst({
        where: { ...scope, id: scanEventId }, select: { personCodeSnapshot: true },
      }) : null;
      if (scanEventId && !eventKey) throw notFound();
      const personLock = `${tenantId}:${locationId}:${eventKey ? eventKey.personCodeSnapshot ?? scanEventId : dto.person_code}`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${personLock}))`;

      const [tenant] = await tx.$queryRaw<Array<{ status: string }>>`
        SELECT status FROM tenants WHERE id = ${tenantId}::uuid FOR SHARE`;
      if (!tenant || ['purged', 'staging_deleting'].includes(tenant.status)) throw notFound();
      const [actor] = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM users WHERE id = ${actorUserId}::uuid AND tenant_id = ${tenantId}::uuid
          AND status = 'active' AND role = 'tenant_manager' AND NOT must_change_password FOR SHARE`;
      if (!actor) throw new ForbiddenException({ code: 'ROLE_FORBIDDEN' });
      const [lockedLocation] = await tx.$queryRaw<Array<{ status: string; createdAt: Date }>>`
        SELECT status, created_at AS "createdAt" FROM locations
        WHERE id = ${locationId}::uuid AND tenant_id = ${tenantId}::uuid
          AND location_code = ${dto.location_id} FOR SHARE`;
      const [lockedPerson] = await tx.$queryRaw<Array<{ status: string; createdAt: Date }>>`
        SELECT status, created_at AS "createdAt" FROM person_mappings
        WHERE id = ${personMappingId}::uuid AND tenant_id = ${tenantId}::uuid AND location_id = ${locationId}::uuid
          AND person_code = ${dto.person_code} FOR SHARE`;
      if (!lockedLocation || !lockedPerson) throw notFound();
      const event = scanEventId ? await tx.scanEvent.findFirst({
        where: { ...scope, id: scanEventId },
        select: {
          action: true, receivedAt: true, canceledAt: true,
          mailJobs: {
            where: { ...scope }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1, select: { status: true },
          },
        },
      }) : null;
      if (scanEventId && !event) throw notFound();

      const requestFingerprint = hash(JSON.stringify([
        locationId, personMappingId, target.kind, scanEventId, dto.action, dto.reason,
        target.kind === 'replace_action' ? target.expectedVersion : target.occurredAt.toISOString(),
      ]));
      const existing = await tx.scanAdjustment.findUnique({
        where: { tenantId_actorUserId_idempotencyKeyHash: {
          tenantId, actorUserId, idempotencyKeyHash,
        } },
      });
      if (existing) {
        if (existing.requestFingerprint !== requestFingerprint) {
          throw new ConflictException({ code: 'SCAN_ADJUSTMENT_IDEMPOTENCY_CONFLICT' });
        }
        return { replayed: true, receipt: this.receipt(existing) };
      }

      if (lockedLocation.status === 'purged' || lockedPerson.status === 'purged') throw notFound();
      const subscription = await tx.subscription.findUnique({
        where: { tenantId }, select: { status: true, startAt: true, endAt: true },
      });
      const [{ now }] = await tx.$queryRaw<Array<{ now: Date }>>`
        SELECT date_trunc('milliseconds', clock_timestamp()) AS now`;
      if (tenant.status !== 'active' || !subscription || !this.license.canSendForStatus(subscription.status)
        || subscription.startAt > now || subscription.endAt <= now) {
        throw new ForbiddenException({ code: 'SUBSCRIPTION_NOT_SENDABLE', message: '当前订阅不允许写入扫码调整' });
      }
      const allowedStatuses = target.kind === 'replace_action' ? ['active', 'inactive'] : ['active'];
      if (!allowedStatuses.includes(lockedLocation.status) || !allowedStatuses.includes(lockedPerson.status)) {
        throw new ConflictException({ code: 'SCAN_ADJUSTMENT_TARGET_INACTIVE' });
      }

      let version: number | null = null;
      let occurredAt: Date;
      if (target.kind === 'replace_action' && event) {
        if (event.canceledAt || event.mailJobs[0]?.status === 'canceled') {
          throw new ConflictException({ code: 'SCAN_ADJUSTMENT_TARGET_CANCELED' });
        }
        const latest = await tx.scanAdjustment.findFirst({
          where: { ...scope, scanEventId, kind: 'replace_action' }, orderBy: { version: 'desc' },
          select: { version: true },
        });
        const currentVersion = latest?.version ?? 0;
        if (target.expectedVersion !== currentVersion) {
          throw new ConflictException({ code: 'SCAN_ADJUSTMENT_VERSION_CONFLICT' });
        }
        version = currentVersion + 1;
        occurredAt = event.receivedAt;
      } else if (target.kind === 'insert_missing_action') {
        occurredAt = target.occurredAt;
        const earliest = Math.max(now.getTime() - BACKFILL_MS, lockedLocation.createdAt.getTime(), lockedPerson.createdAt.getTime());
        if (occurredAt.getTime() < earliest || occurredAt > now) {
          throw new BadRequestException({ code: 'SCAN_ADJUSTMENT_TIME_OUT_OF_RANGE' });
        }
      } else {
        throw notFound();
      }
      const row = await tx.scanAdjustment.create({
        data: {
          ...scope, actorUserId, scanEventId, kind: target.kind, version,
          action: dto.action, originalAction: event?.action ?? null, reason: dto.reason,
          occurredAt, recordedAt: now, idempotencyKeyHash, requestFingerprint,
        },
      });
      await tx.auditLog.create({ data: {
        tenantId, actorUserId, action: 'scan.adjustment.created',
        resourceType: 'scan_adjustment', resourceId: row.id, result: 'success',
        metadataJson: { kind: target.kind, scan_event_id: scanEventId, version },
        createdAt: now,
      } });
      return { replayed: false, receipt: this.receipt(row) };
    });
  }

  async listMissing(user: AuthenticatedUserResponse, dto: ListMissingScansDto) {
    const location = await this.access.assertLocation(user, dto.location_id, true);
    const from = dto.occurred_from ? new Date(dto.occurred_from) : null;
    const before = dto.occurred_before ? new Date(dto.occurred_before) : null;
    if ((from && !Number.isFinite(from.getTime())) || (before && !Number.isFinite(before.getTime()))
      || (from && before && from >= before)) throw new BadRequestException({ code: 'INVALID_HISTORY_RANGE' });
    const scope = hash(JSON.stringify([user.tenant_id, location.id, from, before]));
    const cursor = this.readCursor(dto.cursor, scope);
    const rows = await this.prisma.scanAdjustment.findMany({
      where: {
        tenantId: user.tenant_id, locationId: location.id, kind: 'insert_missing_action',
        ...this.access.resourceLocationWhere(user, true),
        occurredAt: { gte: from ?? undefined, lt: before ?? undefined },
        ...(cursor ? { OR: [
          { occurredAt: { lt: cursor.occurredAt } },
          { occurredAt: cursor.occurredAt, id: { lt: cursor.id } },
        ] } : {}),
      },
      orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
      take: dto.limit + 1,
      select: manualSelect,
    });
    const page = rows.slice(0, dto.limit);
    const last = page.at(-1);
    return {
      items: page.map(row => this.manualItem(row)),
      next_cursor: last && rows.length > dto.limit
        ? Buffer.from(JSON.stringify({ scope, id: last.id, occurred_at: last.occurredAt.toISOString() })).toString('base64url')
        : null,
    };
  }

  async getMissing(user: AuthenticatedUserResponse, adjustmentId: string) {
    const manager = user.role === 'tenant_manager';
    const row = await this.prisma.scanAdjustment.findFirst({
      where: { id: adjustmentId, tenantId: user.tenant_id, kind: 'insert_missing_action',
        ...this.access.resourceLocationWhere(user, true) },
      select: { ...manualSelect, ...(manager ? { reason: true, actorUserId: true, recordedAt: true } : {}) },
    });
    if (!row) throw notFound();
    return {
      ...this.manualItem(row),
      ...(manager ? { reason: row.reason, actor_user_id: row.actorUserId, recorded_at: row.recordedAt?.toISOString() } : {}),
    };
  }

  private receipt(row: ScanAdjustment) {
    const common = { adjustment_id: row.id, kind: row.kind, scan_event_id: row.scanEventId,
      original_action: row.originalAction, action: row.action, recorded_at: row.recordedAt.toISOString() };
    return row.kind === 'replace_action'
      ? { ...common, version: row.version }
      : { ...common, action_source: 'manual_adjustment', occurred_at: row.occurredAt.toISOString(), mail_job: null };
  }

  private manualItem(row: ManualRow) {
    return {
      adjustment_id: row.id, kind: 'insert_missing_action', action_source: 'manual_adjustment',
      scan_event_id: null, original_action: null, mail_job: null,
      action: row.action, effective_action: row.action, occurred_at: row.occurredAt.toISOString(),
      location_id: row.location.locationCode, location_name: row.location.name,
      person_code: row.personMapping.personCode, person_name: row.personMapping.personName,
    };
  }

  private readCursor(value: string | undefined, scope: string) {
    if (value === undefined) return null;
    try {
      const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as {
        scope?: string; id?: string; occurred_at?: string;
      };
      if (parsed.scope === scope && typeof parsed.id === 'string' && UUID.test(parsed.id)
        && typeof parsed.occurred_at === 'string') {
        const occurredAt = new Date(parsed.occurred_at);
        if (Number.isFinite(occurredAt.getTime())) return { id: parsed.id, occurredAt };
      }
    } catch {
      // Invalid cursors use the same safe response as cursors outside the filter scope.
    }
    throw new BadRequestException({ code: 'INVALID_CURSOR' });
  }
}
