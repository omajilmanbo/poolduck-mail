import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import * as argon2 from 'argon2';
import { createHash } from 'node:crypto';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma.service';
import { PlatformTenantsService } from '../src/platform/platform-tenants.service';
import { TENANT_CODE_MAX_ATTEMPTS } from '../src/tenants/tenant-code.generator';

describe('Platform control plane', () => {
  let app: INestApplication;
  let passwordHash: string;
  let storedSession: Record<string, unknown> | null;
  let sessionAdminStatus: string;
  const adminId = 'a1000000-0000-4000-8000-000000000001';
  const sessionId = 'a2000000-0000-4000-8000-000000000001';
  const tenantId = 'a3000000-0000-4000-8000-000000000001';
  const tenantCode = '10PFABC001';
  const password = 'PlatformTestPassword123!';
  const now = new Date('2026-07-29T00:00:00.000Z');
  const tenantRow = {
    id: tenantId,
    tenantCode,
    name: 'Synthetic Tenant',
    status: 'active',
    locationLimit: 1,
    platformVersion: 1,
    createdAt: now,
    subscription: {
      plan: 'manual',
      status: 'trial',
      startAt: now,
      endAt: new Date('2026-08-29T00:00:00.000Z'),
      version: 1,
    },
    users: [{ email: 'manager@example.local', status: 'active' }],
    _count: { locations: 0 },
    platformAuditLogs: [],
  };
  let prisma: any;
  const originalAppEnv = process.env.APP_ENV;

  beforeAll(async () => {
    process.env.PLATFORM_JWT_SECRET = 'platform-test-access-secret';
    process.env.PLATFORM_REFRESH_TOKEN_SECRET = 'platform-test-refresh-secret';
    process.env.PLATFORM_PROVISIONING_SECRET =
      'platform-test-provisioning-secret-with-32-chars';
    passwordHash = await argon2.hash(password);
  });

  beforeEach(async () => {
    storedSession = null;
    sessionAdminStatus = 'active';
    prisma = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      $transaction: jest.fn(async (input: unknown) => {
        if (typeof input === 'function') return input(prisma);
        return Promise.all(input as Promise<unknown>[]);
      }),
      user: { findFirst: jest.fn() },
      session: { updateMany: jest.fn() },
      auditLog: { create: jest.fn().mockResolvedValue(undefined) },
      platformAuditLog: {
        create: jest.fn().mockResolvedValue({ id: 'audit-1' }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      platformAdmin: {
        findUnique: jest.fn().mockResolvedValue({
          id: adminId,
          email: 'root@example.local',
          passwordHash,
          status: 'active',
          identityVersion: 1,
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      platformSession: {
        create: jest.fn(async ({ data }: any) => {
          storedSession = data;
          return data;
        }),
        findUnique: jest.fn(async () =>
          storedSession
            ? {
                ...storedSession,
                platformAdmin: {
                  id: adminId,
                  email: 'root@example.local',
                  status: sessionAdminStatus,
                  identityVersion: 1,
                },
              }
            : null,
        ),
        update: jest.fn(async ({ data }: any) => {
          storedSession = { ...storedSession, ...data };
          return storedSession;
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      platformTenantIdempotency: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue(undefined),
      },
      tenant: {
        findMany: jest.fn().mockResolvedValue([tenantRow]),
        findUnique: jest.fn().mockResolvedValue(tenantRow),
        create: jest.fn().mockResolvedValue(tenantRow),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      subscription: {
        findUnique: jest.fn(),
        updateMany: jest.fn(),
      },
      location: {
        count: jest.fn().mockResolvedValue(0),
        findMany: jest.fn().mockResolvedValue([]),
      },
    };

    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .compile();
    app = module.createNestApplication();
    await app.init();
  });

  afterEach(async () => app.close());
  afterAll(() => {
    if (originalAppEnv === undefined) delete process.env.APP_ENV;
    else process.env.APP_ENV = originalAppEnv;
  });

  function mockDeletionQueries(status = 'active', subscriptionStatus = 'trial') {
    const deletedAt = new Date('2028-02-29T12:00:00.000Z');
    const purgeAfter = new Date('2029-02-28T12:00:00.000Z');
    prisma.$queryRaw = jest.fn(async (query: { strings: string[] }) => {
      const sql = query.strings.join(' ');
      if (sql.includes('FROM platform_sessions')) return [{ password_hash: passwordHash }];
      if (sql.includes('FROM tenants')) return [{
        id: tenantId, status,
        deleted_at: status === 'pending_delete' ? deletedAt : null,
        purge_after: status === 'pending_delete' ? purgeAfter : null,
      }];
      if (sql.includes('UPDATE tenants')) return [{ deleted_at: deletedAt, purge_after: purgeAfter }];
      throw new Error('Unexpected SQL');
    });
    prisma.subscription.findUnique.mockResolvedValue({
      id: 'a4000000-0000-4000-8000-000000000001',
      tenantId,
      status: subscriptionStatus,
      startAt: new Date('2028-01-01T00:00:00.000Z'),
      endAt: new Date('2028-12-31T00:00:00.000Z'),
      version: 1,
    });
    prisma.subscription.update = jest.fn().mockResolvedValue({});
    prisma.subscription.updateMany.mockResolvedValue({ count: 1 });
  }

  function mockRestoreQueries(options: {
    tenantStatus?: string;
    originalTenantStatus?: string;
    originalSubscriptionStatus?: string;
    expired?: boolean;
    subscriptionMismatch?: boolean;
    sessionInvalid?: boolean;
  } = {}) {
    const tenantStatus = options.tenantStatus ?? 'pending_delete';
    const originalTenantStatus = options.originalTenantStatus ?? 'active';
    const originalSubscriptionStatus = options.originalSubscriptionStatus ?? 'trial';
    prisma.$queryRaw = jest.fn(async (query: { strings: string[] }) => {
      const sql = query.strings.join(' ');
      if (sql.includes('FROM platform_sessions')) {
        return options.sessionInvalid ? [] : [{ id: sessionId }];
      }
      if (sql.includes('FROM tenants')) return [{
        status: tenantStatus,
        deleted_from_status: originalTenantStatus,
        deleted_from_subscription_status: originalSubscriptionStatus,
      }];
      if (sql.includes('UPDATE tenants')) {
        return options.expired ? [] : [{ id: tenantId }];
      }
      throw new Error('Unexpected SQL');
    });
    prisma.subscription.updateMany.mockResolvedValue({
      count: options.subscriptionMismatch ? 0 : 1,
    });
    prisma.tenant.findUnique.mockImplementation(async ({ where }: any) =>
      where.id ? {
        ...tenantRow,
        status: originalTenantStatus,
        deletedAt: null,
        purgeAfter: null,
        subscription: {
          ...tenantRow.subscription,
          status: originalSubscriptionStatus,
          version: 3,
        },
      } : tenantRow,
    );
  }

  it.each(['trial', 'active', 'expired', 'suspended'])(
    'restores the previous %s subscription without changing its term',
    async (originalSubscriptionStatus) => {
      process.env.APP_ENV = 'production';
      mockRestoreQueries({ originalSubscriptionStatus });
      const endpoint = `/api/platform/tenants/${tenantCode}/restore`;
      await request(app.getHttpServer()).post(endpoint).send({}).expect(401);
      const agent = request.agent(app.getHttpServer());
      await agent.post('/api/platform/auth/login')
        .send({ email: 'root@example.local', password }).expect(201);
      const response = await agent.post(endpoint).send({}).expect(201);
      expect(response.body).toMatchObject({
        tenant_code: tenantCode,
        status: 'active',
        deleted_at: null,
        purge_after: null,
        subscription: { status: originalSubscriptionStatus, version: 3 },
      });
      expect(prisma.subscription.updateMany).toHaveBeenCalledWith({
        where: { tenantId, status: 'suspended' },
        data: {
          status: originalSubscriptionStatus,
          version: { increment: 1 },
        },
      });
      expect(prisma.subscription.updateMany.mock.calls[0][0].data).not.toHaveProperty('endAt');
      const sql = (prisma.$queryRaw.mock.calls as [any][])
        .map(([query]) => query.strings.join(' ')).join(' ');
      expect(sql).toContain('FOR UPDATE');
      expect(sql).toContain("purge_after > (clock_timestamp() AT TIME ZONE 'UTC')");
      expect(JSON.stringify(prisma.platformAuditLog.create.mock.calls)).not.toContain('manager@example.local');
    },
  );

  it('rejects expired, repeated, and inconsistent restore requests', async () => {
    process.env.APP_ENV = 'production';
    mockRestoreQueries({ expired: true });
    const agent = request.agent(app.getHttpServer());
    await agent.post('/api/platform/auth/login')
      .send({ email: 'root@example.local', password }).expect(201);
    const endpoint = `/api/platform/tenants/${tenantCode}/restore`;
    const expired = await agent.post(endpoint).send({}).expect(409);
    expect(expired.body.code).toBe('PLATFORM_TENANT_RESTORE_EXPIRED');
    expect(prisma.subscription.updateMany).not.toHaveBeenCalled();

    mockRestoreQueries({ tenantStatus: 'active' });
    const repeated = await agent.post(endpoint).send({}).expect(409);
    expect(repeated.body.code).toBe('PLATFORM_TENANT_NOT_PENDING_DELETE');

    mockRestoreQueries({ subscriptionMismatch: true });
    const inconsistent = await agent.post(endpoint).send({}).expect(409);
    expect(inconsistent.body.code).toBe('PLATFORM_TENANT_RESTORE_STATE_INVALID');
  });

  it('requires platform identity and Production for restoration', async () => {
    process.env.APP_ENV = 'production';
    mockRestoreQueries();
    const endpoint = `/api/platform/tenants/${tenantCode}/restore`;
    const tenantJwt = new JwtService({ secret: process.env.JWT_SECRET });
    await request(app.getHttpServer()).post(endpoint)
      .set('Authorization', `Bearer ${tenantJwt.sign({ sub: 'user-1', tenant_id: tenantId })}`)
      .send({}).expect(401);
    const agent = request.agent(app.getHttpServer());
    await agent.post('/api/platform/auth/login')
      .send({ email: 'root@example.local', password }).expect(201);
    await agent.post(endpoint).send({ environment: 'production' }).expect(400);
    await agent.post(endpoint).send([]).expect(400);
    prisma.tenant.findUnique.mockImplementation(async ({ where }: any) =>
      where.tenantCode === 'UNKNOWN' ? null : tenantRow,
    );
    await agent.post('/api/platform/tenants/UNKNOWN/restore').send({}).expect(404);

    mockRestoreQueries({ sessionInvalid: true });
    await agent.post(endpoint).send({}).expect(403);
    expect(prisma.subscription.updateMany).not.toHaveBeenCalled();
    storedSession = { ...storedSession, revokedAt: new Date() };
    await agent.post(endpoint).send({}).expect(401);
    storedSession = { ...storedSession, revokedAt: null, expiresAt: new Date(Date.now() + 60_000) };
    sessionAdminStatus = 'inactive';
    await agent.post(endpoint).send({}).expect(401);
    sessionAdminStatus = 'active';
    process.env.APP_ENV = 'staging';
    mockRestoreQueries();
    await agent.post(endpoint).send({}).expect(503);
    expect(prisma.subscription.updateMany).not.toHaveBeenCalled();
  });

  it('deletes only after platform authentication and password confirmation', async () => {
    process.env.APP_ENV = 'production';
    mockDeletionQueries();
    const endpoint = `/api/platform/tenants/${tenantCode}/delete`;
    await request(app.getHttpServer()).post(endpoint).send({ password }).expect(401);
    const tenantJwt = new JwtService({ secret: process.env.JWT_SECRET });
    await request(app.getHttpServer()).post(endpoint)
      .set('Authorization', `Bearer ${tenantJwt.sign({ sub: 'user-1', tenant_id: tenantId })}`)
      .send({ password }).expect(401);
    const agent = request.agent(app.getHttpServer());
    await agent.post('/api/platform/auth/login')
      .send({ email: 'root@example.local', password }).expect(201);
    await agent.post(endpoint).send({ password: 'incorrect' }).expect(403);
    expect(prisma.subscription.update).not.toHaveBeenCalled();
    await agent.post(endpoint).send({}).expect(400);
    await agent.post(endpoint).send({ password, environment: 'production' }).expect(400);
    prisma.tenant.findUnique.mockImplementation(async ({ where }: any) =>
      where.tenantCode === 'UNKNOWN' ? null : tenantRow,
    );
    await agent.post('/api/platform/tenants/UNKNOWN/delete').send({ password }).expect(404);
    const response = await agent.post(endpoint).send({ password }).expect(201);
    expect(response.body).toMatchObject({
      tenant_code: tenantCode, status: 'pending_delete',
      deleted_at: '2028-02-29T12:00:00.000Z',
      purge_after: '2029-02-28T12:00:00.000Z',
      idempotency_replayed: false,
    });
    expect(prisma.subscription.update).toHaveBeenCalledWith({
      where: { id: 'a4000000-0000-4000-8000-000000000001' },
      data: { status: 'suspended', version: { increment: 1 } },
    });
    const sql = (prisma.$queryRaw.mock.calls as [any][])
      .map(([query]) => query.strings.join(' ')).join(' ');
    expect(sql).toContain("INTERVAL '1 year'");
    expect(sql).toContain('FOR UPDATE');
    expect(JSON.stringify(prisma.platformAuditLog.create.mock.calls)).not.toContain(password);
    expect(JSON.stringify(prisma.platformAuditLog.create.mock.calls)).not.toContain('root@example.local');
  });

  it.each(['trial', 'expired', 'suspended'])(
    'snapshots the previous %s subscription state',
    async (subscriptionStatus) => {
      process.env.APP_ENV = 'production';
      mockDeletionQueries('active', subscriptionStatus);
      const agent = request.agent(app.getHttpServer());
      await agent.post('/api/platform/auth/login')
        .send({ email: 'root@example.local', password }).expect(201);
      await agent.post(`/api/platform/tenants/${tenantCode}/delete`)
        .send({ password }).expect(201);
      const updateQuery = (prisma.$queryRaw.mock.calls as [any][])
        .map(([query]) => query)
        .find((query) => query.strings.join(' ').includes('UPDATE tenants'));
      expect(updateQuery.values).toContain(subscriptionStatus);
      expect(prisma.subscription.update).toHaveBeenCalledTimes(1);
    },
  );

  it('rejects an active subscription without starting tenant deletion', async () => {
    process.env.APP_ENV = 'production';
    mockDeletionQueries('active', 'active');
    const agent = request.agent(app.getHttpServer());
    await agent.post('/api/platform/auth/login')
      .send({ email: 'root@example.local', password }).expect(201);
    const response = await agent.post(`/api/platform/tenants/${tenantCode}/delete`)
      .send({ password }).expect(409);
    expect(response.body.code).toBe('PLATFORM_TENANT_ACTIVE_SUBSCRIPTION');
    expect(prisma.subscription.update).not.toHaveBeenCalled();
    expect((prisma.$queryRaw.mock.calls as [any][])
      .filter(([query]) => query.strings.join(' ').includes('UPDATE tenants'))).toHaveLength(0);
    const audit = prisma.platformAuditLog.create.mock.calls.at(-1)[0].data;
    expect(audit.result).toBe('failure');
    expect(audit.metadataJson.reason).toBe('PLATFORM_TENANT_ACTIVE_SUBSCRIPTION');
  });

  it('rejects revoked sessions and fails closed outside Production', async () => {
    process.env.APP_ENV = 'production';
    mockDeletionQueries();
    const agent = request.agent(app.getHttpServer());
    await agent.post('/api/platform/auth/login')
      .send({ email: 'root@example.local', password }).expect(201);
    const endpoint = `/api/platform/tenants/${tenantCode}/delete`;
    const forgedPlatformToken = new JwtService({
      secret: process.env.PLATFORM_JWT_SECRET,
    }).sign({
      sub: 'a1000000-0000-4000-8000-000000000099',
      platform_admin_id: 'a1000000-0000-4000-8000-000000000099',
      identity_version: 1,
      session_id: storedSession?.id,
      token_type: 'access',
    }, { audience: 'poolduck-platform' });
    await request(app.getHttpServer()).post(endpoint)
      .set('Authorization', `Bearer ${forgedPlatformToken}`)
      .send({ password }).expect(401);
    prisma.$queryRaw.mockResolvedValueOnce([]);
    await agent.post(endpoint).send({ password }).expect(403);
    expect(prisma.subscription.update).not.toHaveBeenCalled();
    storedSession = { ...storedSession, revokedAt: new Date() };
    await agent.post(endpoint).send({ password }).expect(401);
    storedSession = { ...storedSession, revokedAt: null, expiresAt: new Date(0) };
    await agent.post(endpoint).send({ password }).expect(401);
    storedSession = { ...storedSession, expiresAt: new Date(Date.now() + 60000) };
    sessionAdminStatus = 'inactive';
    await agent.post(endpoint).send({ password }).expect(401);
    sessionAdminStatus = 'active';
    process.env.APP_ENV = 'staging';
    await agent.post(endpoint).send({ password }).expect(503);
    expect(prisma.subscription.update).not.toHaveBeenCalled();
  });

  it('does not report deletion success when the subscription write fails', async () => {
    process.env.APP_ENV = 'production';
    mockDeletionQueries();
    prisma.subscription.update.mockRejectedValue(new Error('synthetic transaction failure'));
    const agent = request.agent(app.getHttpServer());
    await agent.post('/api/platform/auth/login')
      .send({ email: 'root@example.local', password }).expect(201);
    await agent.post(`/api/platform/tenants/${tenantCode}/delete`)
      .send({ password }).expect(500);
    const calls = prisma.platformAuditLog.create.mock.calls.map(([input]: [any]) => input.data);
    expect(calls.at(-1).result).toBe('failure');
    expect(calls.at(-1).metadataJson.reason).toBe('TRANSACTION_FAILED');
  });

  it('records a fresh staging cleanup start when retrying an inaccessible tenant', async () => {
    process.env.APP_ENV = 'staging';
    process.env.STAGING_TENANT_DELETE_ENABLED = 'true';
    mockDeletionQueries('staging_deleting', 'suspended');
    const service = app.get(PlatformTenantsService);
    jest.spyOn(service as any, 'purgeStagingTenant').mockResolvedValue(true);
    const agent = request.agent(app.getHttpServer());
    try {
      await agent.post('/api/platform/auth/login')
        .send({ email: 'root@example.local', password }).expect(201);
      const response = await agent.post(`/api/platform/tenants/${tenantCode}/delete`)
        .send({ password }).expect(201);
      expect(response.body.status).toBe('deleted');
      expect(prisma.subscription.update).not.toHaveBeenCalled();
      expect(prisma.platformAuditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({
        targetTenantId: tenantId,
        action: 'platform.tenant.staging_delete_started',
        metadataJson: { environment: 'staging', reason: 'CLEANUP_RETRY_PENDING' },
      }) });
    } finally {
      delete process.env.STAGING_TENANT_DELETE_ENABLED;
    }
  });

  it('replays pending deletion without changing the deadline or subscription', async () => {
    process.env.APP_ENV = 'production';
    mockDeletionQueries('pending_delete');
    const agent = request.agent(app.getHttpServer());
    await agent.post('/api/platform/auth/login')
      .send({ email: 'root@example.local', password }).expect(201);
    const response = await agent.post(`/api/platform/tenants/${tenantCode}/delete`)
      .send({ password }).expect(201);
    expect(response.body.idempotency_replayed).toBe(true);
    expect(prisma.subscription.update).not.toHaveBeenCalled();
    expect((prisma.$queryRaw.mock.calls as [any][])
      .filter(([query]) => query.strings.join(' ').includes('UPDATE tenants'))).toHaveLength(0);
  });

  it('cannot reactivate subscription once deletion owns the tenant lock', async () => {
    mockDeletionQueries('pending_delete');
    const agent = request.agent(app.getHttpServer());
    await agent.post('/api/platform/auth/login')
      .send({ email: 'root@example.local', password }).expect(201);
    const response = await agent.patch(`/api/platform/tenants/${tenantCode}/subscription`)
      .send({
        status: 'active',
        start_at: new Date(Date.now() - 1000).toISOString(),
        end_at: new Date(Date.now() + 86400000).toISOString(),
        version: 1,
      }).expect(409);
    expect(response.body.code).toBe('PLATFORM_TENANT_PENDING_DELETE');
    expect(prisma.subscription.updateMany).not.toHaveBeenCalled();
  });

  it('uses independent cookies, finite session and masked identity', async () => {
    const agent = request.agent(app.getHttpServer());
    const login = await agent
      .post('/api/platform/auth/login')
      .send({ email: 'ROOT@EXAMPLE.LOCAL', password })
      .expect(201);
    expect(login.body.admin).toMatchObject({
      platform_admin_id: adminId,
      email_masked: 'r***t@example.local',
    });
    expect(String(login.headers['set-cookie'])).toContain(
      'poolduck_platform_access=',
    );
    expect(String(login.headers['set-cookie'])).toContain(
      'poolduck_platform_refresh=',
    );
    await agent.get('/api/platform/auth/me').expect(200);
    await agent.post('/api/platform/auth/refresh').expect(201);
    expect(prisma.platformSession.update).toHaveBeenCalled();
    await agent.post('/api/platform/auth/logout').expect(201);
    expect(prisma.platformSession.updateMany).toHaveBeenCalled();
  });

  it('returns one generic failure for missing identity and wrong password', async () => {
    prisma.platformAdmin.findUnique.mockResolvedValue(null);
    const missing = await request(app.getHttpServer())
      .post('/api/platform/auth/login')
      .send({ email: 'missing@example.local', password })
      .expect(401);
    expect(missing.body.code).toBe('PLATFORM_LOGIN_FAILED');
    prisma.platformAdmin.findUnique.mockResolvedValue({
      id: adminId,
      email: 'root@example.local',
      passwordHash,
      status: 'active',
      identityVersion: 1,
    });
    const wrong = await request(app.getHttpServer())
      .post('/api/platform/auth/login')
      .send({ email: 'root@example.local', password: 'WrongPassword123!' })
      .expect(401);
    expect(wrong.body).toMatchObject({
      code: 'PLATFORM_LOGIN_FAILED',
      message: '登录失败',
    });
    expect(JSON.stringify(prisma.platformAuditLog.create.mock.calls)).not.toContain(
      'missing@example.local',
    );
  });

  it('rejects tenant and platform tokens in the opposite API audience', async () => {
    const tenantJwt = new JwtService({ secret: process.env.JWT_SECRET });
    const tenantToken = tenantJwt.sign({
      sub: 'user-1',
      user_id: 'user-1',
      tenant_id: tenantId,
      role: 'tenant_manager',
      session_id: '44444444-4444-4444-8444-444444444444',
      token_type: 'access',
    });
    await request(app.getHttpServer())
      .get('/api/platform/tenants')
      .set('Authorization', `Bearer ${tenantToken}`)
      .expect(401);
    await request(app.getHttpServer())
      .get('/api/platform/audit-logs')
      .set('Authorization', `Bearer ${tenantToken}`)
      .expect(401);
    await request(app.getHttpServer())
      .get('/api/platform/auth/mail-mode')
      .set('Authorization', `Bearer ${tenantToken}`)
      .expect(401);
    await request(app.getHttpServer())
      .get('/api/platform/auth/environment')
      .set('Authorization', `Bearer ${tenantToken}`)
      .expect(401);

    const platformJwt = new JwtService({
      secret: process.env.PLATFORM_JWT_SECRET,
    });
    const platformToken = platformJwt.sign(
      {
        sub: adminId,
        platform_admin_id: adminId,
        identity_version: 1,
        session_id: sessionId,
        token_type: 'access',
      },
      { audience: 'poolduck-platform' },
    );
    await request(app.getHttpServer())
      .get('/api/locations')
      .set('Authorization', `Bearer ${platformToken}`)
      .expect(401);
  });

  describe('location-limit rejection audit', () => {
    const path = `/api/platform/tenants/${tenantCode}/location-limit`;
    const requestId = 'Quota_Request-123';
    let agent: ReturnType<typeof request.agent>;

    beforeEach(async () => {
      agent = request.agent(app.getHttpServer());
      await agent.post('/api/platform/auth/login')
        .send({ email: 'root@example.local', password })
        .expect(201);
      prisma.platformAuditLog.create.mockClear();
    });

    it.each([
      { scenario: 'stale version', version: 2, usage: 2, updatedRows: 1, reason: 'PLATFORM_VERSION_CONFLICT', attempts: 0 },
      { scenario: 'below current usage', version: 1, usage: 2, updatedRows: 1, reason: 'LOCATION_LIMIT_BELOW_CURRENT_USAGE', attempts: 0 },
      { scenario: 'concurrent version change', version: 1, usage: 1, updatedRows: 0, reason: 'PLATFORM_VERSION_CONFLICT', attempts: 1 },
    ])('audits $scenario once as $reason', async ({
      version, usage, updatedRows, reason, attempts,
    }) => {
      prisma.location.count.mockResolvedValue(usage);
      prisma.tenant.updateMany.mockResolvedValue({ count: updatedRows });

      await agent.patch(path).set('X-Request-Id', requestId)
        .send({ location_limit: 1, version }).expect(409)
        .expect(({ body }) => expect(body.code).toBe(reason));

      expect(prisma.tenant.updateMany).toHaveBeenCalledTimes(attempts);
      expect(prisma.platformAuditLog.create.mock.calls).toEqual([[{
        data: {
          platformAdminId: adminId,
          targetTenantId: tenantId,
          requestId,
          action: 'platform.location_limit.update',
          resourceType: 'tenant',
          resourceId: tenantId,
          result: 'denied',
          metadataJson: { reason },
        },
      }]]);
    });

    it.each([undefined, 'synthetic@example.local', 'a'.repeat(129)])(
      'generates an audit request ID for missing or unsafe input (%s)',
      async (header) => {
        const patch = agent.patch(path);
        if (header !== undefined) patch.set('X-Request-Id', header);
        await patch.send({ location_limit: 2, version: 2 }).expect(409);

        expect(prisma.platformAuditLog.create).toHaveBeenCalledTimes(1);
        const { data } = prisma.platformAuditLog.create.mock.calls[0][0];
        expect(data.requestId).toMatch(/^[0-9a-f-]{36}$/);
        expect(data.metadataJson).toEqual({ reason: 'PLATFORM_VERSION_CONFLICT' });
      },
    );

    it.each([
      { version: 2, reason: 'PLATFORM_VERSION_CONFLICT', message: '数据已被其他操作更新，请刷新后重试' },
      { version: 1, reason: 'LOCATION_LIMIT_BELOW_CURRENT_USAGE', message: 'location_limit 不能低于当前计数' },
    ])('preserves $reason when the audit insert fails', async ({ version, reason, message }) => {
      prisma.location.count.mockResolvedValue(2);
      prisma.platformAuditLog.create.mockRejectedValueOnce(new Error('synthetic insert failure'));

      await agent.patch(path).set('X-Request-Id', requestId)
        .send({ location_limit: 1, version }).expect(409).expect({ code: reason, message });

      expect(prisma.platformAuditLog.create).toHaveBeenCalledTimes(1);
      expect(prisma.tenant.updateMany).not.toHaveBeenCalled();
    });

    it('keeps the existing success audit on a valid update', async () => {
      prisma.location.count.mockResolvedValue(2);
      prisma.tenant.findUnique
        .mockResolvedValueOnce(tenantRow)
        .mockResolvedValueOnce(tenantRow)
        .mockResolvedValueOnce({ ...tenantRow, locationLimit: 2, platformVersion: 2 });

      await agent.patch(path).set('X-Request-Id', requestId)
        .send({ location_limit: 2, version: 1 }).expect(200)
        .expect(({ body }) => expect(body).toMatchObject({ location_limit: 2, platform_version: 2 }));

      expect(prisma.platformAuditLog.create.mock.calls).toEqual([[{
        data: {
          platformAdminId: adminId,
          targetTenantId: tenantId,
          requestId,
          action: 'platform.location_limit.update',
          resourceType: 'tenant',
          resourceId: tenantId,
          result: 'success',
          metadataJson: { old_limit: 1, new_limit: 2, new_version: 2 },
        },
      }]]);
    });

    it('keeps unauthenticated and tenant requests outside the quota audit', async () => {
      const tenantToken = new JwtService({ secret: process.env.JWT_SECRET }).sign({
        sub: 'user-1',
        user_id: 'user-1',
        tenant_id: tenantId,
        role: 'tenant_manager',
      });
      await request(app.getHttpServer()).patch(path).set('X-Request-Id', requestId)
        .send({ location_limit: 1, version: 2 }).expect(401);
      await request(app.getHttpServer()).patch(path).set('X-Request-Id', requestId)
        .set('Authorization', `Bearer ${tenantToken}`)
        .send({ location_limit: 1, version: 2 }).expect(401);
      expect(prisma.tenant.findUnique).not.toHaveBeenCalled();
      expect(prisma.platformAuditLog.create).not.toHaveBeenCalled();
    });

    it('leaves unknown targets, invalid payloads, and database failures outside the quota audit', async () => {
      prisma.tenant.findUnique.mockResolvedValueOnce(null);
      await agent.patch('/api/platform/tenants/10PFABC999/location-limit')
        .set('X-Request-Id', requestId).send({ location_limit: 1, version: 1 }).expect(404);
      await agent.patch(path).set('X-Request-Id', requestId)
        .send({ location_limit: 0, version: 1 }).expect(400);
      prisma.location.count.mockRejectedValueOnce(new Error('synthetic quota read failure'));
      await agent.patch(path).set('X-Request-Id', requestId)
        .send({ location_limit: 1, version: 1 }).expect(500);
      expect(prisma.tenant.updateMany).not.toHaveBeenCalled();
      expect(prisma.platformAuditLog.create).not.toHaveBeenCalled();
    });
  });

  describe('read-only operations manual', () => {
    const path = '/api/platform/auth/manual';

    it('requires a live platform session on each read and never loads tenant data', async () => {
      const agent = request.agent(app.getHttpServer());
      await agent.get(path).expect(401);
      await agent.post('/api/platform/auth/login')
        .send({ email: 'root@example.local', password }).expect(201);
      const response = await agent.get(path).expect('Cache-Control', 'no-store').expect(200);
      expect(response.body).toEqual({
        sections: expect.arrayContaining([
          expect.objectContaining({ title: 'テナントの作成', items: expect.any(Array) }),
          expect.objectContaining({ title: 'メールが届かないとき', items: expect.any(Array) }),
          expect.objectContaining({
            title: 'バックアップとデータベースの復旧',
            caution: expect.stringContaining('この画面からデータベースを復旧することはできません'),
            items: expect.arrayContaining([
              expect.stringContaining('自動バックアップはまだ始まっていません'),
              expect.stringContaining('最後に正常だった日時'),
              expect.stringContaining('復元先全体を非公開'),
              expect.stringContaining('送信結果が不明なメールは再送しない'),
            ]),
          }),
        ]),
      });
      expect(response.text).not.toMatch(/@|https?:|example|Synthetic|password|token|secret/i);
      expect(prisma.tenant.findMany).not.toHaveBeenCalled();
      expect(prisma.tenant.findUnique).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();

      sessionAdminStatus = 'inactive';
      await agent.get(path).expect(401);
      sessionAdminStatus = 'active';
      const session = storedSession;
      storedSession = { ...session, expiresAt: new Date(0) };
      await agent.get(path).expect(401);
      storedSession = { ...session, revokedAt: new Date() };
      const denied = await agent.get(path).expect(401);
      expect(denied.body).not.toHaveProperty('sections');
      storedSession = session;
      await agent.post('/api/platform/auth/logout').expect(201);
      await agent.get(path).expect(401);
    });

    it.each([
      ['tenant_manager', true],
      ['tenant_manager', false],
      ['operator', false],
    ] as const)('denies %s (initial password required: %s)', async (role, mustChange) => {
      const userId = 'a4000000-0000-4000-8000-000000000001';
      prisma.user.findFirst.mockResolvedValue({
        id: userId, tenantId, role, status: 'active', mustChangePassword: mustChange,
        tenant: { tenantCode, status: 'active' },
      });
      const token = new JwtService({ secret: process.env.JWT_SECRET }).sign({
        sub: userId, user_id: userId, tenant_id: tenantId, role,
        session_id: sessionId, token_type: 'access',
      });
      const me = await request(app.getHttpServer()).get('/api/auth/me')
        .set('Cookie', `poolduck_access=${token}`).expect(200);
      expect(me.body.user.role).toBe(role);
      expect(Boolean(me.body.user.must_change_password)).toBe(mustChange);

      const denied = await request(app.getHttpServer()).get(path)
        .set('Cookie', `poolduck_access=${token}`).expect(401);
      expect(denied.body).not.toHaveProperty('sections');
      await request(app.getHttpServer()).get(path)
        .set('Authorization', `Bearer ${token}`).expect(401);
      expect(prisma.platformSession.findUnique).not.toHaveBeenCalled();
    });
  });

  it('exposes only the effective mail mode to an authenticated platform admin', async () => {
    await request(app.getHttpServer())
      .get('/api/platform/auth/mail-mode')
      .expect(401);
    const agent = request.agent(app.getHttpServer());
    await agent.post('/api/platform/auth/login')
      .send({ email: 'root@example.local', password })
      .expect(201);
    const response = await agent.get('/api/platform/auth/mail-mode').expect(200);
    expect(response.body).toEqual({ mode: 'mock' });
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('returns the trusted deletion environment only to platform admins', async () => {
    await request(app.getHttpServer()).get('/api/platform/auth/environment').expect(401);
    const agent = request.agent(app.getHttpServer());
    await agent.post('/api/platform/auth/login')
      .send({ email: 'root@example.local', password }).expect(201);
    process.env.APP_ENV = 'production';
    const production = await agent.get('/api/platform/auth/environment').expect(200);
    expect(production.body).toEqual({ environment: 'production', deletion_enabled: true });
    process.env.APP_ENV = 'staging';
    process.env.STAGING_TENANT_DELETE_ENABLED = 'false';
    const staging = await agent.get('/api/platform/auth/environment').expect(200);
    expect(staging.body).toEqual({ environment: 'staging', deletion_enabled: false });
    expect(staging.headers['cache-control']).toBe('no-store');
    process.env.STAGING_TENANT_DELETE_ENABLED = 'true';
    const enabled = await agent.get('/api/platform/auth/environment').expect(200);
    expect(enabled.body).toEqual({ environment: 'staging', deletion_enabled: true });
    process.env.APP_ENV = 'local';
    const local = await agent.get('/api/platform/auth/environment').expect(200);
    expect(local.body).toEqual({ environment: 'unavailable', deletion_enabled: false });
    expect(local.headers['cache-control']).toBe('no-store');
    delete process.env.STAGING_TENANT_DELETE_ENABLED;
  });

  it('lists only minimal summaries and atomically creates an idempotent tenant', async () => {
    const agent = request.agent(app.getHttpServer());
    await agent
      .post('/api/platform/auth/login')
      .send({ email: 'root@example.local', password })
      .expect(201);
    const list = await agent.get('/api/platform/tenants').expect(200);
    expect(list.body[0]).toMatchObject({
      tenant_code: tenantCode,
      location_limit: 1,
      location_count: 0,
      manager: { email_masked: 'm***r@example.local' },
    });
    expect(JSON.stringify(list.body)).not.toContain('password');
    expect(JSON.stringify(list.body)).not.toContain('manager@example.local');
    expect(list.body[0]).not.toHaveProperty('tenant_id');

    const startAt = new Date(Date.now() - 60_000).toISOString();
    const endAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000).toISOString();
    const body = {
      name: 'Synthetic Tenant',
      manager_email: 'manager@example.local',
      subscription_status: 'trial',
      start_at: startAt,
      end_at: endAt,
      location_limit: 1,
    };
    const created = await agent
      .post('/api/platform/tenants')
      .set('Idempotency-Key', 'create-synthetic-1')
      .send(body)
      .expect(201);
    expect(created.body.temporary_password).toHaveLength(28);
    expect(prisma.tenant.create).toHaveBeenCalledTimes(1);
    expect(
      JSON.stringify(prisma.platformAuditLog.create.mock.calls),
    ).not.toContain(created.body.temporary_password);

    prisma.platformTenantIdempotency.findUnique.mockResolvedValue({
      requestFingerprint: createHash('sha256')
        .update(
          JSON.stringify({
            name: body.name,
            manager_email: body.manager_email,
            subscription_status: body.subscription_status,
            start_at: body.start_at,
            end_at: body.end_at,
            location_limit: body.location_limit,
          }),
        )
        .digest('hex'),
      platformAdminId: adminId,
      tenant: tenantRow,
    });
    const replay = await agent
      .post('/api/platform/tenants')
      .set('Idempotency-Key', 'create-synthetic-1')
      .send(body)
      .expect(201);
    expect(replay.body.idempotency_replayed).toBe(true);
    expect(replay.body.temporary_password).toBe(
      created.body.temporary_password,
    );
  });

  describe('tenant provisioning failures', () => {
    const key = 'synthetic-provision-key';
    const endpoint = '/api/platform/tenants';
    const body = {
      name: 'Synthetic Provisioning',
      manager_email: 'provision@example.local',
      subscription_status: 'active' as const,
      start_at: now.toISOString(),
      end_at: new Date(Date.now() + 86_400_000).toISOString(),
      location_limit: 1,
    };
    const actor = {
      platform_admin_id: adminId, session_id: sessionId,
      identity_version: 1, email_masked: 'r***t@example.local',
    };
    const create = (requestId?: string) =>
      app.get(PlatformTenantsService).createTenant(actor, key, body, requestId);
    const collision = new Prisma.PrismaClientKnownRequestError('synthetic collision', {
      code: 'P2002', meta: { target: ['tenant_code'] }, clientVersion: 'test',
    });

    it.each([undefined, 'bad@example.local', 'x'.repeat(129)])(
      'replaces a missing or unsafe request ID in a rollback event',
      async (requestId) => {
        prisma.platformTenantIdempotency.create.mockRejectedValue(new Error('fixture detail'));
        await expect(create(requestId)).rejects.toMatchObject({ status: 500 });
        expect(prisma.platformAuditLog.create.mock.calls).toEqual([[{ data: {
          platformAdminId: adminId, targetTenantId: null,
          requestId: expect.stringMatching(/^[a-f0-9-]{36}$/),
          action: 'platform.tenant.create', resourceType: 'tenant', resourceId: 'unknown',
          result: 'failure', metadataJson: { reason: 'TRANSACTION_ROLLED_BACK' },
        } }]]);
      },
    );

    it('keeps the generic failure when the rollback audit is unwritable', async () => {
      const agent = request.agent(app.getHttpServer());
      await agent.post('/api/platform/auth/login').send({ email: 'root@example.local', password }).expect(201);
      prisma.platformAuditLog.create.mockClear().mockRejectedValue(new Error('audit detail'));
      prisma.platformTenantIdempotency.create.mockRejectedValue(new Error('database detail'));
      await agent.post(endpoint).set('Idempotency-Key', key).set('X-Request-Id', 'test-rollback')
        .send(body).expect(500, { statusCode: 500, message: 'Internal server error' });
      expect(prisma.platformAuditLog.create).toHaveBeenCalledTimes(1);
      expect(prisma.platformAuditLog.create.mock.calls[0][0].data.result).toBe('failure');
      expect(prisma.auditLog.create).not.toHaveBeenCalled();
    });

    it('records only the final outcome of automatic tenant code retries', async () => {
      prisma.tenant.create.mockRejectedValueOnce(collision);
      await expect(create('retry-ok')).resolves.toMatchObject({ idempotency_replayed: false });
      expect(prisma.tenant.create).toHaveBeenCalledTimes(2);
      prisma.tenant.create.mockClear().mockRejectedValue(collision);
      await expect(create('retry-exhausted')).rejects.toMatchObject({ status: 500 });
      expect(prisma.tenant.create).toHaveBeenCalledTimes(TENANT_CODE_MAX_ATTEMPTS);
      expect(prisma.platformAuditLog.create.mock.calls.map(([{ data }]: any) =>
        [data.requestId, data.result])).toEqual([['retry-ok', 'success'], ['retry-exhausted', 'failure']]);
    });

    it('does not record a rollback when a transaction cannot start or commit acknowledgement is lost', async () => {
      prisma.$transaction.mockRejectedValueOnce(new Error('unavailable'));
      await expect(create('no-tx')).rejects.toMatchObject({ status: 500 });
      prisma.$transaction.mockImplementationOnce(async (callback: (tx: unknown) => Promise<unknown>) => {
        await callback(prisma);
        const error = new Error('statement completion unknown', { cause: { originalCode: '40003' } });
        error.name = 'DriverAdapterError';
        throw error;
      });
      await expect(create('unknown-commit')).rejects.toMatchObject({ status: 500 });
      expect(prisma.tenant.create).toHaveBeenCalledTimes(1);
      expect(prisma.platformAuditLog.create.mock.calls.map(([{ data }]: any) =>
        [data.requestId, data.result])).toEqual([['unknown-commit', 'success']]);
    });

    it('rejects a new operation when its required audit fails', async () => {
      prisma.platformAuditLog.create.mockRejectedValue(new Error('audit unavailable'));
      await expect(create('first-audit-unavailable')).rejects.toMatchObject({ status: 500 });
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.platformAuditLog.create.mock.calls.map(([{ data }]: any) => data.result))
        .toEqual(['success', 'failure']);
    });

    it('recovers an existing key after its initial subscription end, including during an audit outage', async () => {
      const original = { ...body,
        start_at: new Date(Date.now() - 120_000).toISOString(),
        end_at: new Date(Date.now() - 60_000).toISOString(),
      };
      const fingerprint = createHash('sha256').update(JSON.stringify(original)).digest('hex');
      const existing = {
        requestFingerprint: fingerprint, platformAdminId: adminId, tenant: tenantRow,
        expiresAt: new Date(Date.now() + 60_000),
      };
      const service = app.get(PlatformTenantsService);
      prisma.platformAuditLog.create.mockRejectedValue(new Error('audit unavailable'));
      prisma.platformTenantIdempotency.findUnique.mockResolvedValueOnce(existing);
      await expect(service.createTenant(actor, key, original)).resolves.toMatchObject({ idempotency_replayed: true });
      prisma.platformTenantIdempotency.findUnique.mockResolvedValueOnce({ ...existing, platformAdminId: 'another-admin' });
      await expect(service.createTenant(actor, key, original)).rejects.toMatchObject({ status: 409 });
      prisma.platformTenantIdempotency.findUnique.mockResolvedValueOnce({ ...existing, expiresAt: new Date(0) });
      await expect(service.createTenant(actor, key, original)).rejects.toMatchObject({ status: 400 });
      await expect(service.createTenant(actor, 'fresh-key', original)).rejects.toMatchObject({ status: 400 });
      expect(prisma.tenant.create).not.toHaveBeenCalled();
    });

    it('does not retry or record a rollback for a post-commit presentation error', async () => {
      // Use the same error as a retryable transaction collision to exercise the catch boundary.
      jest.spyOn(app.get(PlatformTenantsService) as any, 'presentTenant').mockImplementation(() => { throw collision; });
      await expect(create('committed')).rejects.toBe(collision);
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.platformAuditLog.create).toHaveBeenCalledTimes(1);
      expect(prisma.platformAuditLog.create.mock.calls[0][0].data.result).toBe('success');
    });

    it('excludes unauthorized submissions and idempotency conflicts from rollback events', async () => {
      const tenantToken = new JwtService({ secret: process.env.JWT_SECRET })
        .sign({ sub: 'user-1', tenant_id: tenantId, role: 'tenant_manager' });
      await request(app.getHttpServer()).post(endpoint).set('Authorization', `Bearer ${tenantToken}`)
        .set('Idempotency-Key', key).send(body).expect(401);
      expect(prisma.$transaction).not.toHaveBeenCalled();
      prisma.platformTenantIdempotency.findUnique.mockResolvedValue({
        requestFingerprint: 'different-request', platformAdminId: adminId, tenant: tenantRow,
      });
      await expect(create('conflict')).rejects.toMatchObject({
        status: 409, response: { code: 'IDEMPOTENCY_KEY_CONFLICT' },
      });
      expect(prisma.tenant.create).not.toHaveBeenCalled();
      expect(prisma.platformAuditLog.create).not.toHaveBeenCalled();
    });
  });

  it('enforces the location quota before creating a location', async () => {
    prisma.user.findFirst.mockResolvedValue({
      id: 'user-1',
      tenantId,
      tenant: { tenantCode },
      username: null,
      email: 'manager@example.local',
      role: 'tenant_manager',
      status: 'active',
      mustChangePassword: false,
    });
    prisma.tenant.findUnique.mockResolvedValue({ locationLimit: 1 });
    prisma.location.count.mockResolvedValue(1);
    prisma.location.findFirst = jest.fn().mockResolvedValue(null);
    prisma.locationLegacyIdentifier = {
      findFirst: jest.fn().mockResolvedValue(null),
    };
    prisma.location.create = jest.fn();

    const token = new JwtService({ secret: process.env.JWT_SECRET }).sign({
      sub: 'user-1',
      user_id: 'user-1',
      tenant_id: tenantId,
      role: 'tenant_manager',
      session_id: '44444444-4444-4444-8444-444444444444',
      token_type: 'access',
    });
    const response = await request(app.getHttpServer())
      .post('/api/locations')
      .set('Authorization', `Bearer ${token}`)
      .send({ location_name: 'Over Limit' })
      .expect(409);
    expect(response.body.code).toBe('LOCATION_LIMIT_REACHED');
    expect(prisma.location.create).not.toHaveBeenCalled();
  });

  it('guards platform audit access and rejects invalid filters or expired sessions', async () => {
    await request(app.getHttpServer()).get('/api/platform/audit-logs').expect(401);
    const agent = request.agent(app.getHttpServer());
    await agent.post('/api/platform/auth/login').send({ email: 'root@example.local', password }).expect(201);
    await agent.get('/api/platform/audit-logs?platform_admin_id=wrong').expect(400);
    await agent.get('/api/platform/audit-logs?target_tenant_id=wrong').expect(400);
    await agent.get('/api/platform/audit-logs?limit=101').expect(400);
    await agent.get('/api/platform/audit-logs?cursor=invalid').expect(400);
    await agent.get('/api/platform/audit-logs?created_from=2026-08-01T00:00:00.000Z&created_to=2026-07-01T00:00:00.000Z').expect(400);
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
    sessionAdminStatus = 'inactive';
    await agent.get('/api/platform/audit-logs').expect(401);
  });

  it('filters and paginates platform audit with a safe field allowlist', async () => {
    const agent = request.agent(app.getHttpServer());
    await agent.post('/api/platform/auth/login').send({ email: 'root@example.local', password }).expect(201);
    const first = Array.from({ length: 26 }, (_, index) => ({
      id: `b1000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
      platformAdminId: adminId,
      targetTenantId: index === 0 ? null : tenantId,
      targetTenant: index === 0 ? null : { tenantCode, name: 'Synthetic person@example.local', status: 'active' },
      action: index === 0 ? 'platform.tenant.staging_deleted' : 'platform.tenant.create',
      resourceType: 'tenant', resourceId: tenantId, result: 'success',
      metadataJson: { reason: 'DELETED', environment: 'staging', counts: { users: 2 },
        email: 'person@example.local', arbitrary: 'private text', token: 'secret' },
      createdAt: new Date(`2026-07-${String(30 - index).padStart(2, '0')}T00:00:00.000Z`),
    }));
    prisma.platformAuditLog.findMany.mockResolvedValueOnce(first).mockResolvedValueOnce([]);
    const url = `/api/platform/audit-logs?limit=25&target_tenant_id=${tenantId}&result=success`;
    const response = await agent.get(url).expect(200);
    expect(response.body.items).toHaveLength(25);
    expect(response.body.next_cursor).toBeTruthy();
    expect(response.body.items[0].target_tenant).toBeNull();
    expect(response.body.items[0].metadata).toEqual({ reason: 'DELETED', environment: 'staging', counts: { users: 2 } });
    expect(JSON.stringify(response.body)).not.toContain('person@example.local');
    expect(JSON.stringify(response.body)).not.toContain('private text');
    expect(prisma.platformAuditLog.findMany.mock.calls[0][0]).toMatchObject({
      where: { targetTenantId: tenantId, result: 'success' }, take: 26,
    });
    await agent.get(`${url}&cursor=${encodeURIComponent(response.body.next_cursor)}`).expect(200);
    await agent.get(`/api/platform/audit-logs?cursor=${encodeURIComponent(response.body.next_cursor)}`).expect(400);
    expect(prisma.platformAuditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ action: 'platform.audit.query', platformAdminId: adminId }),
    }));
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });
});
