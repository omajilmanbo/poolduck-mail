import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { AuditService } from '../audit/audit.service';
import { AuthenticatedUserResponse } from '../auth/auth.types';
import { LicenseService } from '../license/license.service';
import { LocationAccessService } from '../location-access/location-access.service';
import { mailHistoryFailureMessage, safeMailFailureMessage } from '../mail-jobs/mail-history-failure';
import { MAIL_PROVIDER_CONFIG_TOKEN, MailProviderConfig } from '../mail-jobs/mail-provider.config';
import { PrismaService } from '../prisma.service';
import { CreateScanEventDto, ExportScanEventsDto, ListScanEventsDto } from './dto';
import { actionFilteredIds, HistoryCursor } from './action-filter';
import { findSameActionWarnings } from './same-action-warning';
import {
  CreateScanEventResponse,
  CancelScanEventResponse,
  ScanAction,
  ScanActionSource,
  ScanEventHistoryItem,
  ScanEventListResponse,
  ScanHistoryStatus,
  SameActionWarning,
} from './scan-events.types';
import {
  CANCEL_WAITING_MAIL_JOB_SQL,
  MARK_SCAN_EVENT_CANCELED_SQL,
} from './scan-cancellation.sql';

const MAIL_TEMPLATE_KEYS = {
  entry: 'scan_entry_notice_v2',
  exit: 'scan_exit_notice_v2',
} as const;
const SCAN_DEDUPLICATION_WINDOW_MS = 10_000;
const SCAN_CANCELLATION_WINDOW_MS = 10_000;
const IDEMPOTENCY_RETENTION_MS = 24 * 60 * 60 * 1000;
const SCAN_ROUTE = 'POST:/api/scan-events';
const ACTION_CODE_PATTERN = /^([EX])([0-9A-HJKMNP-TV-Z]{12})$/;

function singleLineMailText(value: string): string {
  return Array.from(value, (character) => {
    const code = character.codePointAt(0) ?? 0;
    return code < 32 || code === 127 ? ' ' : character;
  }).join('');
}

type ParsedActionCode = {
  personCode: string;
  action: Exclude<ScanAction, 'unknown'>;
};

type IdempotencyContext = {
  keyHash: string;
  requestFingerprint: string;
};

type ScanPersistenceClient = Pick<
  Prisma.TransactionClient,
  'mailJob' | 'scanRequestIdempotency'
>;

function cancellationWindow(
  mailJob: { status: string; cancelUntil: Date | null } | undefined,
  serverTime: Date,
) {
  const deadline = mailJob?.cancelUntil ?? null;
  return {
    can_cancel: mailJob?.status === 'waiting' && deadline !== null && serverTime < deadline,
    cancel_until: deadline?.toISOString() ?? null,
    server_time: serverTime.toISOString(),
  };
}

@Injectable()
export class ScanEventsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly licenseService: LicenseService,
    private readonly audit: AuditService,
    private readonly locationAccess: LocationAccessService,
    @Inject(MAIL_PROVIDER_CONFIG_TOKEN) private readonly mailProviderConfig: MailProviderConfig,
  ) {}

  async listScanEvents(
    user: AuthenticatedUserResponse,
    query: ListScanEventsDto,
  ): Promise<ScanEventListResponse> {
    const selectedLocation = query.location_id
      ? await this.locationAccess.assertLocation(user, query.location_id, true)
      : null;

    const cursor = this.decodeCursor(query.cursor);
    return this.prisma.$transaction(async (tx) => {
      const rows = await this.deviceHistoryRows(tx, user, selectedLocation?.id, query, query.limit + 1, cursor);
      if (!rows.length) return { items: [], next_cursor: null };
      const page = rows.slice(0, query.limit);
      const warnings = await findSameActionWarnings(tx, user.tenant_id, page.map(row => row.id));
      const serverTime = await this.databaseNow(tx, 'wall');
      const last = page.at(-1);
      return {
        items: page.map(row => ({
          ...this.historyFields(row, warnings.get(row.id)),
          ...cancellationWindow(row.mailJobs[0], serverTime),
        })),
        next_cursor: rows.length > query.limit && last ? this.encodeCursor(last.createdAt, last.id) : null,
      };
    }, { isolationLevel: 'RepeatableRead' });
  }

  async getScanEvent(
    user: AuthenticatedUserResponse,
    scanEventId: string,
  ): Promise<ScanEventHistoryItem> {
    const manager = user.role === 'tenant_manager';
    return this.prisma.$transaction(async (tx) => {
      const row = await tx.scanEvent.findFirst({
        where: {
          id: scanEventId,
          tenantId: user.tenant_id,
          ...this.locationAccess.resourceLocationWhere(user, true),
        },
        select: this.historySelect(manager),
      });
      if (!row) {
        throw new NotFoundException({
          code: 'SCAN_EVENT_NOT_FOUND',
          message: 'scan_event不存在或不属于当前租户',
        });
      }
      const warnings = await findSameActionWarnings(tx, user.tenant_id, [row.id]);
      const serverTime = await this.databaseNow(tx, 'wall');
      const adjustment = row.adjustments?.[0];
      return {
        ...this.historyFields(row, warnings.get(row.id)),
        ...(manager ? {
          adjustment_version: adjustment?.version ?? 0,
          adjustment: adjustment?.recordedAt && adjustment.reason !== undefined && adjustment.actorUserId
            ? {
                adjustment_id: adjustment.id, reason: adjustment.reason,
                actor_user_id: adjustment.actorUserId, recorded_at: adjustment.recordedAt.toISOString(),
              }
            : null,
        } : {}),
        ...cancellationWindow(row.mailJobs[0], serverTime),
      };
    }, { isolationLevel: 'RepeatableRead' });
  }

  async exportScanEvents(user: AuthenticatedUserResponse, query: ExportScanEventsDto) {
    const selectedLocation = query.location_id
      ? await this.locationAccess.assertLocation(user, query.location_id, true)
      : null;
    this.assertExportRange(query.created_from, query.created_to);
    const read = (tx: Prisma.TransactionClient) => this.deviceHistoryRows(tx, user, selectedLocation?.id, query, 5000);
    const rows = query.action
      ? await this.prisma.$transaction(read, { isolationLevel: 'RepeatableRead' })
      : await read(this.prisma);
    await this.audit.record({
      tenantId: user.tenant_id,
      actorUserId: user.user_id,
      action: 'scan.export',
      resourceType: 'scan_event',
      resourceId: user.tenant_id,
      result: 'success',
      metadata: { created_from: query.created_from, created_to: query.created_to, count: rows.length },
    });
    return '\uFEFF' + [
      [
        'received_at',
        'location',
        'person_code',
        'person_name',
        'action',
        'action_source',
        'status',
        'effective_status',
        'canceled_at',
        'mail_job_id',
        'effective_action',
      ],
      ...rows.map((row) => {
        const item = this.historyFields(row);
        return [
          item.received_at,
          item.location_name ?? '',
          item.person_code ?? item.scan_code,
          item.person_name ?? '',
          item.action,
          item.action_source,
          item.status,
          item.effective_status,
          item.canceled_at ?? '',
          item.mail_job?.mail_job_id ?? '',
          item.effective_action ?? '',
        ];
      }),
    ].map((row) => row.map((value) => this.csvCell(String(value))).join(',')).join('\r\n');
  }

  async createScanEvent(
    user: AuthenticatedUserResponse,
    dto: CreateScanEventDto,
    idempotencyKey?: string,
  ): Promise<CreateScanEventResponse> {
    let parsedCode: ParsedActionCode;
    try {
      parsedCode = this.parseActionCode(dto.scan_code);
    } catch (error) {
      await this.audit.record({
        tenantId: user.tenant_id,
        actorUserId: user.user_id,
        action: 'scan.action_code.denied',
        resourceType: 'scan_event',
        resourceId: dto.location_id,
        result: 'denied',
        metadata: { location_id: dto.location_id },
      });
      throw error;
    }

    let normalizedIdempotencyKey: string | null;
    try {
      normalizedIdempotencyKey =
        this.normalizeIdempotencyKey(idempotencyKey);
    } catch (error) {
      await this.audit.record({
        tenantId: user.tenant_id,
        actorUserId: user.user_id,
        action: 'scan.idempotency_key.denied',
        resourceType: 'scan_event',
        resourceId: dto.location_id,
        result: 'denied',
        metadata: { location_id: dto.location_id },
      });
      throw error;
    }

    const requestReceivedAt = await this.databaseNow(this.prisma);
    const authorizedLocation = await this.locationAccess.assertLocation(
      user,
      dto.location_id,
    );
    const internalLocationId = authorizedLocation.id;
    if (authorizedLocation.status !== 'active') {
      throw new NotFoundException({
        code: 'LOCATION_INACTIVE',
        message: 'location已停用，不能扫码',
      });
    }
    const idempotency = normalizedIdempotencyKey
      ? this.buildIdempotencyContext(
          normalizedIdempotencyKey,
          internalLocationId,
          parsedCode,
        )
      : null;

    if (idempotency) {
      const replay = await this.findIdempotentReplay(
        this.prisma,
        user.tenant_id,
        idempotency,
        requestReceivedAt,
      );
      if (replay) {
        await this.recordScanAudit(user, replay, dto.location_id);
        return replay;
      }
    }

    const license = await this.licenseService.checkTenantLicense(user.tenant_id);
    try {
      this.licenseService.assertCanSend(license.status);
    } catch (error) {
      await this.audit.record({
        tenantId: user.tenant_id,
        actorUserId: user.user_id,
        action: 'subscription.scan.denied',
        resourceType: 'subscription',
        resourceId: user.tenant_id,
        result: 'denied',
        metadata: { status: license.status },
      });
      throw error;
    }

    const location = await this.prisma.location.findFirst({
      where: {
        ...this.locationAccess.locationWhere(user, {
          id: internalLocationId,
        }),
      },
      select: {
        id: true,
        name: true,
        status: true,
        tenant: {
          select: {
            name: true,
          },
        },
      },
    });

    if (!location) {
      await this.locationAccess.recordDenied(user, dto.location_id);
      throw new NotFoundException({
        code: 'LOCATION_NOT_FOUND',
        message: 'location不存在或不属于当前租户',
      });
    }

    if (location.status !== 'active') {
      throw new NotFoundException({
        code: 'LOCATION_INACTIVE',
        message: 'location已停用，不能扫码',
      });
    }

    const personMapping = await this.prisma.personMapping.findFirst({
      where: {
        tenantId: user.tenant_id,
        locationId: internalLocationId,
        personCode: parsedCode.personCode,
        status: 'active',
      },
      select: {
        id: true,
        personCode: true,
        personName: true,
        email: true,
      },
    });

    const rawPayload = JSON.stringify({
      location_id: dto.location_id,
      person_code: parsedCode.personCode,
      action: parsedCode.action,
    });

    if (!personMapping) {
      throw new NotFoundException({
        code: 'SCAN_CODE_NOT_MAPPED',
        message: 'person_code未在当前 location 找到映射邮箱',
      });
    }

    let result: CreateScanEventResponse;
    try {
      result = await this.prisma.$transaction(async (tx) => {
        // ADR-017 uses one PostgreSQL timestamp for the scan fact, the
        // cancellation deadline and the first-send deadline. Application-node
        // clock skew must never change either authorization boundary.
        const receivedAt = await this.databaseNow(tx);
        if (idempotency) {
          await tx.$executeRawUnsafe(
            'SELECT pg_advisory_xact_lock(hashtext($1))',
            `scan-idempotency:${user.tenant_id}:${idempotency.keyHash}`,
          );
          const replay = await this.findIdempotentReplay(
            tx,
            user.tenant_id,
            idempotency,
            receivedAt,
          );
          if (replay) {
            return replay;
          }
        }

        const lockKey = `${user.tenant_id}:${internalLocationId}:${personMapping.personCode}`;
        await tx.$executeRawUnsafe(
          'SELECT pg_advisory_xact_lock(hashtext($1))',
          lockKey,
        );

        const duplicateAfter = new Date(
          receivedAt.getTime() - SCAN_DEDUPLICATION_WINDOW_MS,
        );
        const existing = await tx.scanEvent.findFirst({
          where: {
            tenantId: user.tenant_id,
            locationId: internalLocationId,
            personMappingId: personMapping.id,
            receivedAt: { gt: duplicateAfter },
            mailJobs: { some: { status: { not: 'canceled' } } },
          },
          orderBy: [{ receivedAt: 'desc' }, { id: 'desc' }],
          select: {
            id: true,
            personCodeSnapshot: true,
            action: true,
            actionSource: true,
            mailJobs: {
              orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
              take: 1,
              select: {
                id: true,
                subject: true,
                status: true,
                retryCount: true,
                scheduledAt: true,
                cancelUntil: true,
                errorMessage: true,
              },
            },
          },
        });

        const existingMailJob = existing?.mailJobs[0];
        if (existing && existingMailJob) {
          if (existing.action !== parsedCode.action) {
            throw new ConflictException({
              code: 'SCAN_ACTION_CONFLICT',
              message: '同一人员 10 秒内已记录不同动作',
              scan_event_id: existing.id,
              existing_action: existing.action,
            });
          }

          const duplicate: CreateScanEventResponse = {
            scan_event_id: existing.id,
            mail_job_id: existingMailJob.id,
            mail_subject: existingMailJob.subject,
            person_code:
              existing.personCodeSnapshot ?? personMapping.personCode,
            action: parsedCode.action,
            action_source: existing.actionSource as ScanActionSource,
            status: existingMailJob.status as CreateScanEventResponse['status'],
            effective_status: 'active',
            mail_status: existingMailJob.status as CreateScanEventResponse['mail_status'],
            ...cancellationWindow(existingMailJob, receivedAt),
            canceled_at: null,
            retry_count: existingMailJob.retryCount,
            scheduled_at:
              existingMailJob.scheduledAt?.toISOString() ?? null,
            error_message: existingMailJob.errorMessage,
            deduplicated: true,
            same_action_warning: null,
          };
          await this.storeIdempotency(
            tx,
            user.tenant_id,
            idempotency,
            duplicate,
            receivedAt,
          );
          return duplicate;
        }

        const scanEvent = await tx.scanEvent.create({
          data: {
            tenantId: user.tenant_id,
            locationId: internalLocationId,
            personMappingId: personMapping.id,
            personCodeSnapshot: personMapping.personCode,
            scanCode: personMapping.personCode,
            scanType: parsedCode.action,
            action: parsedCode.action,
            actionSource: 'person_action_code',
            rawPayload,
            receivedAt,
            createdByUserId: user.user_id,
          },
          select: { id: true },
        });

        const mailSubject = this.buildMailSubject(
          location.tenant.name,
          location.name,
          parsedCode.action,
        );
        const mailBody = this.buildMailBody({
          personName: personMapping.personName,
          timestamp: this.formatJapanTimestamp(receivedAt),
          action: parsedCode.action,
        });

        const deadline = new Date(receivedAt.getTime() + SCAN_CANCELLATION_WINDOW_MS);
        const mailJob = await tx.mailJob.create({
          data: {
            tenantId: user.tenant_id,
            locationId: location.id,
            personMappingId: personMapping.id,
            scanEventId: scanEvent.id,
            tenantNameSnapshot: location.tenant.name,
            locationNameSnapshot: location.name,
            personNameSnapshot: personMapping.personName,
            personCodeSnapshot: personMapping.personCode,
            actionSnapshot: parsedCode.action,
            contextSnapshotSource: 'scan_relation',
            toEmail: personMapping.email,
            subject: mailSubject,
            body: mailBody,
            templateKey: MAIL_TEMPLATE_KEYS[parsedCode.action],
            deliveryMode: this.mailProviderConfig.kind === 'mock' ? 'mock' : 'oci',
            createdAt: receivedAt,
            cancelUntil: deadline,
            sendNotBefore: deadline,
            status: 'waiting',
          },
          select: {
            id: true,
            status: true,
            cancelUntil: true,
          },
        });

        const warnings = await findSameActionWarnings(tx, user.tenant_id, [scanEvent.id]);
        const created: CreateScanEventResponse = {
          scan_event_id: scanEvent.id,
          mail_job_id: mailJob.id,
          mail_subject: mailSubject,
          person_code: personMapping.personCode,
          action: parsedCode.action,
          action_source: 'person_action_code',
          status: 'waiting',
          effective_status: 'active',
          mail_status: 'waiting',
          ...cancellationWindow(mailJob, receivedAt),
          canceled_at: null,
          retry_count: 0,
          scheduled_at: null,
          error_message: null,
          deduplicated: false,
          same_action_warning: warnings.get(scanEvent.id) ?? null,
        };
        await this.storeIdempotency(
          tx,
          user.tenant_id,
          idempotency,
          created,
          receivedAt,
        );
        return created;
      });
    } catch (error) {
      if (error instanceof ConflictException) {
        await this.audit.record({
          tenantId: user.tenant_id,
          actorUserId: user.user_id,
          action: 'scan.action.conflict',
          resourceType: 'scan_event',
          resourceId: dto.location_id,
          result: 'denied',
          metadata: {
            location_id: dto.location_id,
            action: parsedCode.action,
          },
        });
      }
      throw error;
    }

    await this.recordScanAudit(user, result, dto.location_id);
    return result;
  }

  async cancelScanEvent(
    user: AuthenticatedUserResponse,
    scanEventId: string,
  ): Promise<CancelScanEventResponse> {
    const event = await this.prisma.scanEvent.findFirst({
      where: {
        id: scanEventId,
        tenantId: user.tenant_id,
        ...this.locationAccess.resourceLocationWhere(user, true),
      },
      select: {
        id: true,
        locationId: true,
        personCodeSnapshot: true,
        canceledAt: true,
        mailJobs: {
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: 1,
          select: { id: true, status: true, cancelUntil: true },
        },
      },
    });

    const mailJob = event?.mailJobs[0];
    if (!event || !event.locationId || !mailJob) {
      await this.audit.record({
        tenantId: user.tenant_id,
        actorUserId: user.user_id,
        action: 'scan.cancel',
        resourceType: 'scan_event',
        resourceId: scanEventId,
        result: 'denied',
        metadata: { reason: 'SCAN_EVENT_NOT_FOUND' },
      });
      throw new NotFoundException({
        code: 'SCAN_EVENT_NOT_FOUND',
        message: 'scan_event does not exist in the authorized location',
      });
    }

    if (event.canceledAt && mailJob.status === 'canceled') {
      await this.recordCancellationAudit(user, event.id, mailJob.id, event.locationId, 'already_canceled');
      return this.canceledResponse(
        event.id,
        mailJob.id,
        event.canceledAt,
        await this.databaseNow(this.prisma),
      );
    }

    const outcome = await this.prisma.$transaction(async (tx) => {
      const serverTime = await this.databaseNow(tx);
      await tx.$executeRawUnsafe(
        'SELECT pg_advisory_xact_lock(hashtext($1))',
        `${user.tenant_id}:${event.locationId}:${event.personCodeSnapshot ?? event.id}`,
      );
      const canceledCount = await tx.$executeRawUnsafe(
        CANCEL_WAITING_MAIL_JOB_SQL,
        mailJob.id,
        user.tenant_id,
        event.locationId,
        event.id,
      );

      if (canceledCount === 1) {
        await tx.$executeRawUnsafe(
          MARK_SCAN_EVENT_CANCELED_SQL,
          user.user_id,
          event.id,
          user.tenant_id,
          event.locationId,
        );
      }

      const current = await tx.scanEvent.findFirst({
        where: { id: event.id, tenantId: user.tenant_id, locationId: event.locationId },
        select: {
          canceledAt: true,
          mailJobs: {
            where: { id: mailJob.id },
            take: 1,
            select: { id: true, status: true, cancelUntil: true },
          },
        },
      });
      return { canceledCount, current, serverTime };
    });

    const currentJob = outcome.current?.mailJobs[0];
    if (outcome.current?.canceledAt && currentJob?.status === 'canceled') {
      const result = outcome.canceledCount === 1 ? 'success' : 'already_canceled';
      await this.recordCancellationAudit(user, event.id, mailJob.id, event.locationId, result);
      return this.canceledResponse(
        event.id,
        mailJob.id,
        outcome.current.canceledAt,
        outcome.serverTime,
      );
    }

    if (currentJob?.status === 'waiting') {
      await this.recordCancellationAudit(user, event.id, mailJob.id, event.locationId, 'expired');
      throw new ConflictException({
        code: 'SCAN_CANCEL_WINDOW_EXPIRED',
        message: 'The cancellation window has expired',
      });
    }

    await this.recordCancellationAudit(user, event.id, mailJob.id, event.locationId, 'not_available');
    throw new ConflictException({
      code: 'SCAN_CANCEL_NOT_AVAILABLE',
      message: 'This scan can no longer be canceled',
    });
  }

  private canceledResponse(
    scanEventId: string,
    mailJobId: string,
    canceledAt: Date,
    serverTime: Date,
  ): CancelScanEventResponse {
    return {
      scan_event_id: scanEventId,
      mail_job_id: mailJobId,
      effective_status: 'canceled',
      mail_status: 'canceled',
      canceled_at: canceledAt.toISOString(),
      server_time: serverTime.toISOString(),
    };
  }

  private async recordCancellationAudit(
    user: AuthenticatedUserResponse,
    scanEventId: string,
    mailJobId: string,
    locationId: string,
    result: 'success' | 'already_canceled' | 'expired' | 'race_lost' | 'not_available',
  ): Promise<void> {
    await this.audit.record({
      tenantId: user.tenant_id,
      actorUserId: user.user_id,
      action: 'scan.cancel',
      resourceType: 'scan_event',
      resourceId: scanEventId,
      result: result === 'success' || result === 'already_canceled' ? 'success' : 'denied',
      metadata: {
        location_id: locationId,
        mail_job_id: mailJobId,
        reason: result === 'success' || result === 'already_canceled' ? 'OPERATOR_MISTAKE' : result,
      },
    });
  }

  private parseActionCode(value: string): ParsedActionCode {
    const raw = value.endsWith('\r\n')
      ? value.slice(0, -2)
      : value.endsWith('\r') || value.endsWith('\n')
        ? value.slice(0, -1)
        : value;
    const match = ACTION_CODE_PATTERN.exec(raw);
    if (!match) {
      throw new BadRequestException({
        code: 'ACTION_CODE_INVALID',
        message: '动作码格式无效，应为 E<person_code> 或 X<person_code>',
      });
    }

    return {
      action: match[1] === 'E' ? 'entry' : 'exit',
      personCode: match[2],
    };
  }

  private normalizeIdempotencyKey(value?: string): string | null {
    if (value === undefined) {
      return null;
    }
    const normalized = value.trim();
    if (!/^[!-~]{8,200}$/.test(normalized)) {
      throw new BadRequestException({
        code: 'IDEMPOTENCY_KEY_INVALID',
        message: 'Idempotency-Key 必须为 8–200 位可见 ASCII 字符',
      });
    }
    return normalized;
  }

  private buildIdempotencyContext(
    key: string,
    locationId: string,
    parsedCode: ParsedActionCode,
  ): IdempotencyContext {
    return {
      keyHash: this.sha256(key),
      requestFingerprint: this.sha256(
        JSON.stringify({
          location_id: locationId,
          person_code: parsedCode.personCode,
          action: parsedCode.action,
        }),
      ),
    };
  }

  private async findIdempotentReplay(
    client: ScanPersistenceClient,
    tenantId: string,
    idempotency: IdempotencyContext,
    now: Date,
  ): Promise<CreateScanEventResponse | null> {
    const record = await client.scanRequestIdempotency.findFirst({
      where: {
        tenantId,
        route: SCAN_ROUTE,
        keyHash: idempotency.keyHash,
        expiresAt: { gt: now },
      },
      select: {
        requestFingerprint: true,
        mailJobId: true,
      },
    });
    if (!record) {
      return null;
    }
    if (record.requestFingerprint !== idempotency.requestFingerprint) {
      throw new ConflictException({
        code: 'IDEMPOTENCY_KEY_CONFLICT',
        message: 'Idempotency-Key 已用于不同的扫码请求',
      });
    }

    const mailJob = await client.mailJob.findFirst({
      where: { id: record.mailJobId, tenantId },
      select: {
        id: true,
        subject: true,
        status: true,
        retryCount: true,
        scheduledAt: true,
        cancelUntil: true,
        errorMessage: true,
        actionSnapshot: true,
        scanEvent: {
          select: {
            id: true,
            personCodeSnapshot: true,
            action: true,
            actionSource: true,
            canceledAt: true,
          },
        },
      },
    });
    if (!mailJob) {
      throw new ConflictException({
        code: 'IDEMPOTENCY_RESULT_NOT_FOUND',
        message: '幂等记录对应的扫码结果不存在',
      });
    }
    if (
      mailJob.scanEvent.action === 'unknown' ||
      mailJob.actionSnapshot !== mailJob.scanEvent.action
    ) {
      throw new ConflictException({
        code: 'IDEMPOTENCY_RESULT_INVALID',
        message: '幂等记录对应的扫码与邮件动作不一致',
      });
    }

    const canceled = mailJob.status === 'canceled';
    return {
      scan_event_id: mailJob.scanEvent.id,
      mail_job_id: mailJob.id,
      mail_subject: mailJob.subject,
      person_code: mailJob.scanEvent.personCodeSnapshot ?? '',
      action: mailJob.scanEvent.action as Exclude<ScanAction, 'unknown'>,
      action_source: mailJob.scanEvent.actionSource as ScanActionSource,
      status: mailJob.status as CreateScanEventResponse['status'],
      effective_status: canceled ? 'canceled' : 'active',
      mail_status: mailJob.status as CreateScanEventResponse['mail_status'],
      ...cancellationWindow(mailJob, now),
      canceled_at: mailJob.scanEvent.canceledAt?.toISOString() ?? null,
      retry_count: mailJob.retryCount,
      scheduled_at: mailJob.scheduledAt?.toISOString() ?? null,
      error_message: safeMailFailureMessage(mailJob.errorMessage),
      deduplicated: true,
      same_action_warning: null,
    };
  }

  private async storeIdempotency(
    tx: Prisma.TransactionClient,
    tenantId: string,
    idempotency: IdempotencyContext | null,
    result: CreateScanEventResponse,
    now: Date,
  ): Promise<void> {
    if (!idempotency) {
      return;
    }
    await tx.scanRequestIdempotency.upsert({
      where: {
        tenantId_route_keyHash: {
          tenantId,
          route: SCAN_ROUTE,
          keyHash: idempotency.keyHash,
        },
      },
      create: {
        tenantId,
        route: SCAN_ROUTE,
        keyHash: idempotency.keyHash,
        requestFingerprint: idempotency.requestFingerprint,
        scanEventId: result.scan_event_id,
        mailJobId: result.mail_job_id,
        expiresAt: new Date(now.getTime() + IDEMPOTENCY_RETENTION_MS),
      },
      update: {
        requestFingerprint: idempotency.requestFingerprint,
        scanEventId: result.scan_event_id,
        mailJobId: result.mail_job_id,
        expiresAt: new Date(now.getTime() + IDEMPOTENCY_RETENTION_MS),
        createdAt: now,
      },
    });
  }

  private async recordScanAudit(
    user: AuthenticatedUserResponse,
    result: CreateScanEventResponse,
    locationId: string,
  ): Promise<void> {
    await this.audit.record({
      tenantId: user.tenant_id,
      actorUserId: user.user_id,
      action: result.deduplicated ? 'scan.deduplicated' : 'scan.created',
      resourceType: 'scan_event',
      resourceId: result.scan_event_id,
      result: 'success',
      metadata: {
        location_id: locationId,
        mail_job_id: result.mail_job_id,
        action: result.action,
        action_source: result.action_source,
        ...(result.same_action_warning ? { same_action_warning: result.same_action_warning } : {}),
      },
    });
  }

  private sha256(value: string): string {
    return createHash('sha256').update(value, 'utf8').digest('hex');
  }

  private buildMailSubject(
    tenantName: string,
    locationName: string,
    action: Exclude<ScanAction, 'unknown'>,
  ): string {
    const actionText = action === 'entry' ? '入室' : '退室';
    const fixed = `【】【】からのお知らせ-${actionText}`;
    const names = [tenantName, locationName].map((name) =>
      Array.from(singleLineMailText(name)),
    );
    const originalLengths = names.map((name) => name.length);
    const budget = 255 - fixed.length;
    while (names[0].length + names[1].length > budget) {
      const longer = names[0].length >= names[1].length ? 0 : 1;
      names[longer].pop();
    }
    const displayNames = names.map((name, index) =>
      name.length < originalLengths[index]
        ? `${name.slice(0, -1).join('')}…`
        : name.join(''),
    );
    return `【${displayNames[0]}】【${displayNames[1]}】からのお知らせ-${actionText}`;
  }

  private buildMailBody(input: {
    personName: string;
    timestamp: string;
    action: Exclude<ScanAction, 'unknown'>;
  }): string {
    const actionText = input.action === 'entry' ? '入室' : '退室';
    return `${singleLineMailText(input.personName)} 様\n\n区分：${actionText}\n時刻：${input.timestamp}（日本時間）\n\n※このメールは入退室メール送信アプリから自動送信されています。\nお心当たりがない場合は、お手数ですが、このメールを破棄してください。`;
  }

  private formatJapanTimestamp(value: Date): string {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Tokyo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(value);
    const part = (type: string) => parts.find((item) => item.type === type)?.value;
    return `${part('year')}年${part('month')}月${part('day')}日 ${part('hour')}:${part('minute')}:${part('second')}`;
  }

  private async deviceHistoryRows(
    tx: Prisma.TransactionClient,
    user: AuthenticatedUserResponse,
    locationId: string | undefined,
    query: ListScanEventsDto | ExportScanEventsDto,
    take: number,
    cursor?: HistoryCursor | null,
  ) {
    const where: Prisma.ScanEventWhereInput = query.action ? {
      tenantId: user.tenant_id,
      id: { in: await actionFilteredIds(tx, 'scan', user, locationId, { ...query, action: query.action }, take, cursor) },
    } : {
      tenantId: user.tenant_id,
      ...(locationId ? { locationId } : {}),
      ...this.locationAccess.resourceLocationWhere(user, true),
      ...(query.created_from || query.created_to
        ? {
            createdAt: {
              ...(query.created_from ? { gte: new Date(query.created_from) } : {}),
              ...(query.created_to ? { lte: new Date(query.created_to) } : {}),
            },
          }
        : {}),
      ...(query.status
        ? { mailJobs: { some: { status: query.status } } }
        : {}),
      ...(cursor
        ? {
            OR: [
              { createdAt: { lt: cursor.createdAt } },
              { createdAt: cursor.createdAt, id: { lt: cursor.id } },
            ],
          }
        : {}),
    };
    return tx.scanEvent.findMany({
      where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take, select: this.historySelect(),
    });
  }

  private historySelect(includeAdjustmentDetails = false) {
    return {
      id: true,
      locationId: true,
      personCodeSnapshot: true,
      scanCode: true,
      scanType: true,
      action: true,
      actionSource: true,
      receivedAt: true,
      createdAt: true,
      canceledAt: true,
      location: { select: { locationCode: true, name: true } },
      adjustments: {
        where: { kind: 'replace_action' },
        orderBy: { version: 'desc' as const },
        take: 1,
        select: {
          id: true, action: true, version: true,
          ...(includeAdjustmentDetails ? { reason: true, actorUserId: true, recordedAt: true } : {}),
        },
      },
      mailJobs: {
        orderBy: [{ createdAt: 'desc' as const }, { id: 'desc' as const }],
        take: 1,
        select: {
          id: true,
          status: true,
          sentAt: true,
          cancelUntil: true,
          scheduledAt: true,
          errorMessage: true,
          locationNameSnapshot: true,
          personNameSnapshot: true,
          personCodeSnapshot: true,
          actionSnapshot: true,
        },
      },
    };
  }

  private historyFields(row: {
    id: string;
    locationId: string | null;
    personCodeSnapshot: string | null;
    scanCode: string;
    scanType: string;
    action: string;
    actionSource: string;
    receivedAt: Date;
    canceledAt: Date | null;
    adjustments?: Array<{ action: string }>;
    location: { locationCode: string; name: string } | null;
    mailJobs: Array<{
      id: string;
      status: string;
      sentAt: Date | null;
      cancelUntil: Date | null;
      scheduledAt: Date | null;
      errorMessage: string | null;
      locationNameSnapshot: string;
      personNameSnapshot: string;
      personCodeSnapshot: string;
      actionSnapshot: string;
    }>;
  }, warning?: SameActionWarning): Omit<ScanEventHistoryItem, 'can_cancel' | 'cancel_until' | 'server_time'> {
    const mailJob = row.mailJobs[0] ?? null;
    const status: ScanHistoryStatus =
      (mailJob?.status as ScanHistoryStatus | undefined) ?? 'queued';
    const canceled = row.canceledAt !== null || status === 'canceled';
    const action = row.action as ScanAction;
    const adjustment = row.adjustments?.[0];

    return {
      scan_event_id: row.id,
      location_id: row.location?.locationCode ?? null,
      location_name:
        mailJob?.locationNameSnapshot ?? row.location?.name ?? null,
      person_code:
        mailJob?.personCodeSnapshot ?? row.personCodeSnapshot,
      person_name: mailJob?.personNameSnapshot ?? null,
      scan_code: row.scanCode,
      scan_type: row.scanType,
      same_action_warning: warning ?? null,
      action,
      effective_action: canceled ? null : (adjustment?.action as ScanAction | undefined) ?? action,
      adjustment_kind: adjustment ? 'replace_action' : null,
      action_source: row.actionSource as ScanActionSource,
      received_at: row.receivedAt.toISOString(),
      status,
      effective_status: canceled ? 'canceled' : 'active',
      mail_status: status,
      canceled_at: row.canceledAt?.toISOString() ?? null,
      mail_job: mailJob
        ? {
            mail_job_id: mailJob.id,
            status: mailJob.status,
            action: mailJob.actionSnapshot as ScanAction,
            sent_at: mailJob.sentAt?.toISOString() ?? null,
            error_message: mailHistoryFailureMessage(mailJob),
          }
        : null,
    };
  }

  private async databaseNow(client: {
    $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
  }, clock: 'transaction' | 'wall' = 'transaction'): Promise<Date> {
    const rows = await client.$queryRawUnsafe<Array<{ now: Date }>>(
      clock === 'wall' ? "SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now" : "SELECT CURRENT_TIMESTAMP AT TIME ZONE 'UTC' AS now",
    );
    const now = rows[0]?.now;
    if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
      throw new Error('PostgreSQL did not return a valid current timestamp');
    }
    return now;
  }

  private encodeCursor(createdAt: Date, id: string) {
    return Buffer.from(
      JSON.stringify({ created_at: createdAt.toISOString(), id }),
    ).toString('base64url');
  }

  private decodeCursor(cursor?: string): { createdAt: Date; id: string } | null {
    if (!cursor) {
      return null;
    }

    try {
      const parsed = JSON.parse(
        Buffer.from(cursor, 'base64url').toString('utf8'),
      ) as { created_at?: unknown; id?: unknown };
      const createdAt = new Date(String(parsed.created_at ?? ''));
      if (
        Number.isNaN(createdAt.getTime()) ||
        typeof parsed.id !== 'string' ||
        !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(parsed.id)
      ) {
        throw new Error('invalid cursor');
      }
      return { createdAt, id: parsed.id };
    } catch {
      throw new BadRequestException({
        code: 'INVALID_CURSOR',
        message: 'cursor无效',
      });
    }
  }

  private assertExportRange(createdFrom: string, createdTo: string) {
    const from = new Date(createdFrom);
    const to = new Date(createdTo);
    if (from > to || to.getTime() - from.getTime() > 31 * 24 * 60 * 60 * 1000) {
      throw new BadRequestException({ code: 'INVALID_EXPORT_RANGE', message: '导出时间范围必须为 31 天以内' });
    }
  }

  private csvCell(value: string) {
    const safe = /^[=+\-@]/.test(value) ? `'${value}` : value;
    return `"${safe.replace(/"/g, '""')}"`;
  }

}
