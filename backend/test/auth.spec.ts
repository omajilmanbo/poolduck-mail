import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test, TestingModule } from '@nestjs/testing';
import * as argon2 from 'argon2';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma.service';

const DUMMY_TEST_HASH =
  '$argon2id$v=19$m=65536,t=3,p=4$UgDSqK4u6aW1VlnypZuvDw$+J8Xad+ShD8yU2FVCBeeihzR1/yM57cWIt76pnfF8Wk';

describe('Auth API', () => {
  let app: INestApplication;
  let prisma: {
    tenant: { findUnique: jest.Mock };
    user: { findFirst: jest.Mock; update: jest.Mock; updateMany: jest.Mock };
    auditLog: { create: jest.Mock };
    session: {
      create: jest.Mock;
      findFirst: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
    };
    $transaction: jest.Mock;
  };

  const tenantId = '11111111-1111-4111-8111-111111111111';
  const tenantCode = '10CA000001';
  const tenant = { id: tenantId, tenantCode, name: '合成校 NorthEdge', status: 'active' };
  const otherTenantId = '22222222-2222-4222-8222-222222222222';
  const userId = '33333333-3333-4333-8333-333333333333';
  const sessionId = '44444444-4444-4444-8444-444444444444';
  const username = 'local-operator';
  const email = 'operator@example.local';
  const password = 'correct-password';

  beforeAll(() => {
    process.env.JWT_SECRET = 'auth-spec-secret';
    process.env.JWT_ACCESS_TOKEN_TTL_SECONDS = '900';
    process.env.JWT_REFRESH_TOKEN_TTL_SECONDS = '604800';
  });

  beforeEach(async () => {
    delete process.env.AUTH_ACCEPT_LEGACY_TENANT_UUID;
    process.env.AUTH_LOGIN_MAX_PER_IP = '1000';
    process.env.AUTH_LOGIN_MAX_PER_TENANT = '1000';
    process.env.AUTH_LOGIN_MAX_PER_IDENTIFIER = '1000';
    process.env.AUTH_LOGIN_MAX_PER_COMPOSITE = '1000';
    prisma = {
      tenant: { findUnique: jest.fn() },
      user: {
        findFirst: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      auditLog: { create: jest.fn().mockResolvedValue(undefined) },
      session: {
        create: jest.fn().mockResolvedValue(undefined),
        findFirst: jest.fn(),
        update: jest.fn().mockResolvedValue(undefined),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      $transaction: jest.fn(),
    };
    prisma.$transaction.mockImplementation(async (callback) => callback(prisma));

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .compile();

    app = moduleFixture.createNestApplication();
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it('logs in an email-less operator by normalized username and sets HttpOnly cookies', async () => {
    const passwordHash = await argon2.hash(password);
    prisma.tenant.findUnique.mockResolvedValue(tenant);
    prisma.user.findFirst.mockResolvedValue(
      operatorUser({ email: null, passwordHash }),
    );
    prisma.user.update.mockResolvedValue(undefined);

    const response = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({
        tenant_code: ' 10ca000001 ',
        identifier: ' LOCAL-OPERATOR ',
        password,
      })
      .expect(201);

    expect(response.body.access_token).toBeUndefined();
    expect(response.body.expires_in).toBe(900);
    expect(response.headers['set-cookie']).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^poolduck_access=.*HttpOnly.*SameSite=Lax/),
        expect.stringMatching(/^poolduck_refresh=.*HttpOnly.*SameSite=Lax/),
      ]),
    );
    expect(response.body.user).toEqual({
      user_id: userId,
      tenant_code: tenantCode,
      tenant_name: tenant.name,
      username,
      email: null,
      role: 'operator',
    });
    expect(response.body.user.tenant_id).toBeUndefined();
    for (const cookie of response.get('Set-Cookie') ?? []) {
      const payload = app.get(JwtService).decode(cookie.split(';')[0].split('=')[1]);
      expect(payload).not.toHaveProperty('tenant_name');
      expect(JSON.stringify(payload)).not.toContain(tenant.name);
    }
    expect(JSON.stringify(prisma.session.create.mock.calls)).not.toContain(tenant.name);
    expect(JSON.stringify(prisma.auditLog.create.mock.calls)).not.toContain(tenant.name);
    expect(prisma.tenant.findUnique).toHaveBeenCalledWith({
      where: { tenantCode },
      select: { id: true, tenantCode: true, name: true, status: true },
    });
    expect(prisma.user.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenantId, username, role: 'operator' },
      }),
    );
    expect(prisma.user.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: userId, tenantId, passwordHash,
          mustChangePassword: false, status: 'active', username, role: 'operator',
        },
        data: { lastLoginAt: expect.any(Date) },
      }),
    );
    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        tenantId,
        actorUserId: userId,
        action: 'auth.login',
        result: 'success',
      }),
    });
  });

  it('uses the selected tenant for the same operator username in two organizations', async () => {
    const passwordHash = await argon2.hash(password);
    const other = { ...tenant, id: otherTenantId, tenantCode: '10CA000002', name: '合成校 SouthEdge' };
    const tenants = [tenant, other];
    prisma.tenant.findUnique.mockImplementation(({ where }) =>
      tenants.find(item => item.tenantCode === where.tenantCode));
    prisma.user.findFirst.mockImplementation(({ where }) => {
      const organization = tenants.find(item => item.id === where.tenantId);
      if (!organization || where.username !== username) return null;
      return operatorUser({
        id: organization === tenant ? userId : '55555555-5555-4555-8555-555555555555',
        tenantId: organization.id, passwordHash,
      });
    });
    for (const organization of tenants) {
      const response = await request(app.getHttpServer()).post('/api/auth/login')
        .send({ tenant_code: organization.tenantCode, identifier: username, password }).expect(201);
      expect(response.body.user).toMatchObject({
        username, tenant_code: organization.tenantCode, tenant_name: organization.name,
      });
      expect(response.text).not.toContain(organization === tenant ? other.name : tenant.name);
    }
    expect(prisma.tenant.findUnique).toHaveBeenCalledTimes(2);
    expect(prisma.user.findFirst).toHaveBeenCalledTimes(2);
  });

  it('rejects a client-supplied tenant name before lookup', async () => {
    const response = await request(app.getHttpServer()).post('/api/auth/login')
      .send({ tenant_code: tenantCode, identifier: username, password, tenant_name: 'ForgedName' }).expect(400);
    expect(response.text).not.toContain('ForgedName');
    expect(prisma.tenant.findUnique).not.toHaveBeenCalled();
  });

  it('logs in an operator by normalized optional email', async () => {
    const passwordHash = await argon2.hash(password);
    prisma.tenant.findUnique.mockResolvedValue(tenant);
    prisma.user.findFirst.mockResolvedValue(operatorUser({ passwordHash }));
    prisma.user.update.mockResolvedValue(undefined);

    await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({
        tenant_code: tenantCode,
        identifier: 'Operator@Example.Local',
        password,
      })
      .expect(201);

    expect(prisma.user.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenantId, email },
      }),
    );
  });

  it('rejects UUID tenant login by default and malformed public tenant codes', async () => {
    const legacyResponse = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({
        tenant_id: tenantId,
        identifier: username,
        password,
      })
      .expect(401);
    expect(legacyResponse.body).toMatchObject({ code: 'LOGIN_FAILED' });

    await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({
        tenant_code: 'INVALID-I',
        identifier: username,
        password,
      })
      .expect(400);

    expect(prisma.tenant.findUnique).not.toHaveBeenCalled();
    expect(prisma.user.findFirst).not.toHaveBeenCalled();
  });

  it('allows UUID tenant login only during an explicit rollback window', async () => {
    process.env.AUTH_ACCEPT_LEGACY_TENANT_UUID = 'true';
    const passwordHash = await argon2.hash(password);
    prisma.tenant.findUnique.mockResolvedValue(tenant);
    prisma.user.findFirst.mockResolvedValue(operatorUser({ passwordHash }));
    prisma.user.update.mockResolvedValue(undefined);

    const response = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ tenant_id: tenantId, identifier: username, password })
      .expect(201);

    expect(response.body.user).toMatchObject({ tenant_code: tenantCode });
    expect(prisma.tenant.findUnique).toHaveBeenCalledWith({
      where: { id: tenantId },
      select: { id: true, tenantCode: true, name: true, status: true },
    });
  });

  it('requires tenant_manager to log in by email', async () => {
    prisma.tenant.findUnique.mockResolvedValue(tenant);
    prisma.user.findFirst.mockResolvedValue(null);

    await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ tenant_code: tenantCode, identifier: 'tenant-manager', password })
      .expect(401);

    expect(prisma.user.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          tenantId,
          username: 'tenant-manager',
          role: 'operator',
        },
      }),
    );
  });

  it.each([
    ['tenant does not exist', null, null, password],
    [
      'identity is in another tenant',
      tenant,
      null,
      password,
    ],
    [
      'password is wrong',
      tenant,
      operatorUser({ passwordHash: 'not-an-argon-hash' }),
      'wrong-password',
    ],
    [
      'user is disabled',
      tenant,
      operatorUser({ status: 'inactive' }),
      password,
    ],
  ])(
    'returns the same login error when %s',
    async (_case, matchedTenant, user, suppliedPassword) => {
      prisma.tenant.findUnique.mockResolvedValue(matchedTenant);
      prisma.user.findFirst.mockResolvedValue(user);

      const response = await request(app.getHttpServer())
        .post('/api/auth/login')
        .send({
          tenant_code: tenantCode,
          identifier: email,
          password: suppliedPassword,
        })
        .expect(401);

      expect(response.body).toMatchObject({
        code: 'LOGIN_FAILED',
        message: '登录失败',
      });
      expect(JSON.stringify(response.body)).not.toContain('tenant');
      expect(JSON.stringify(response.body)).not.toContain('disabled');
      expect(response.text).not.toContain(tenant.name);
      expect(JSON.stringify(prisma.auditLog.create.mock.calls)).not.toContain(tenant.name);
      expect(prisma.user.update).not.toHaveBeenCalled();
    },
  );

  it.each(['ｌocal-operator', 'admin'])(
    'rejects invalid or reserved username %s with the generic login error',
    async (identifier) => {
      prisma.tenant.findUnique.mockResolvedValue(tenant);

      const response = await request(app.getHttpServer())
        .post('/api/auth/login')
        .send({ tenant_code: tenantCode, identifier, password })
        .expect(401);

      expect(response.body.code).toBe('LOGIN_FAILED');
      expect(prisma.user.findFirst).not.toHaveBeenCalled();
    },
  );

  it('supports a matching legacy email field during the compatibility window', async () => {
    const passwordHash = await argon2.hash(password);
    prisma.tenant.findUnique.mockResolvedValue(tenant);
    prisma.user.findFirst.mockResolvedValue(operatorUser({ passwordHash }));
    prisma.user.update.mockResolvedValue(undefined);

    await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({
        tenant_code: tenantCode,
        identifier: 'Operator@Example.Local',
        email,
        password,
      })
      .expect(201);
  });

  it('rejects conflicting legacy and new identity fields without querying a user', async () => {
    const response = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({
        tenant_code: tenantCode,
        identifier: username,
        email,
        password,
      })
      .expect(401);

    expect(response.body.code).toBe('LOGIN_FAILED');
    expect(prisma.user.findFirst).not.toHaveBeenCalled();
  });

  it('rate limits a repeated tenant and identifier hash without revealing account state', async () => {
    process.env.AUTH_LOGIN_MAX_PER_IDENTIFIER = '2';
    process.env.AUTH_LOGIN_MAX_PER_COMPOSITE = '2';
    prisma.tenant.findUnique.mockResolvedValue(tenant);
    prisma.user.findFirst.mockResolvedValue(null);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await request(app.getHttpServer())
        .post('/api/auth/login')
        .send({ tenant_code: tenantCode, identifier: username, password })
        .expect(401);
    }

    const response = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ tenant_code: tenantCode, identifier: username, password })
      .expect(429);
    expect(response.body).toMatchObject({ code: 'LOGIN_RATE_LIMITED' });
    expect(response.text).not.toContain(tenant.name);
  });

  it('returns the current user from signed-token tenant context', async () => {
    const passwordHash = await argon2.hash(password);
    prisma.tenant.findUnique.mockResolvedValue(tenant);
    prisma.user.findFirst
      .mockResolvedValueOnce(managerUser({ passwordHash }))
      .mockResolvedValueOnce(managerUser());
    prisma.user.update.mockResolvedValue(undefined);

    const agent = request.agent(app.getHttpServer());
    await agent
      .post('/api/auth/login')
      .send({ tenant_code: tenantCode, identifier: email, password })
      .expect(201)
      .expect(({ body }) => expect(body.user.tenant_name).toBe(tenant.name));

    await agent
      .get('/api/auth/me')
      .query({ tenant_id: otherTenantId, tenant_name: 'ForgedName' })
      .expect(200)
      .expect({
        user: {
          user_id: userId,
          tenant_code: tenantCode,
          tenant_name: tenant.name,
          username: null,
          email,
          role: 'tenant_manager',
        },
      });

    expect(prisma.user.findFirst).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          id: userId, tenantId,
          sessions: { some: expect.objectContaining({
            tenantId, userId, revokedAt: null,
          }) },
        },
      }),
    );
  });

  it('rejects a token after its user is disabled', async () => {
    prisma.user.findFirst.mockResolvedValue(
      operatorUser({ status: 'inactive' }),
    );
    const jwt = moduleToken({ userId, tenantId, role: 'operator' });

    const response = await request(app.getHttpServer())
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${jwt}`)
      .expect(401);

    expect(response.body).toMatchObject({ code: 'USER_DISABLED' });
    expect(response.text).not.toContain(tenant.name);
  });

  it('rejects unauthenticated and invalid-token requests', async () => {
    await request(app.getHttpServer())
      .get('/api/auth/me')
      .expect(401)
      .expect(({ body }) => {
        expect(body).toMatchObject({ code: 'UNAUTHORIZED', message: '未认证' });
      });

    await request(app.getHttpServer())
      .get('/api/auth/me')
      .set('Authorization', 'Bearer invalid-token')
      .expect(401)
      .expect(({ body }) => {
        expect(body).toMatchObject({ code: 'UNAUTHORIZED', message: '未认证' });
      });
  });

  it('rejects a signed legacy access token without a session id', async () => {
    prisma.user.findFirst.mockResolvedValue(managerUser());
    const token = moduleToken({ userId, tenantId, role: 'tenant_manager', includeSession: false });

    await request(app.getHttpServer())
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${token}`)
      .expect(401)
      .expect(({ body }) => expect(body).toMatchObject({ code: 'UNAUTHORIZED' }));

    expect(prisma.user.findFirst).not.toHaveBeenCalled();
  });

  it('rejects a revoked session access token even while its user remains active', async () => {
    prisma.user.findFirst.mockImplementation(async ({ where }) =>
      where.sessions ? null : managerUser({ mustChangePassword: false }),
    );
    const token = moduleToken({ userId, tenantId, role: 'tenant_manager' });

    await request(app.getHttpServer())
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${token}`)
      .expect(401)
      .expect(({ body }) => expect(body).toMatchObject({ code: 'UNAUTHORIZED' }));
  });

  it('withholds the name on refresh rejection even when a user was loaded', async () => {
    prisma.session.findFirst.mockResolvedValue({ id: sessionId, refreshTokenHash: 'mismatch', user: operatorUser() });
    const token = app.get(JwtService).sign({
      token_type: 'refresh', session_id: sessionId, tenant_id: tenantId, user_id: userId, role: 'operator',
    });
    const response = await request(app.getHttpServer()).post('/api/auth/refresh')
      .set('Cookie', 'poolduck_refresh=' + token).expect(401);
    expect(prisma.session.findFirst).toHaveBeenCalledTimes(1);
    expect(response.body).not.toHaveProperty('user');
    expect(response.text).not.toContain(tenant.name);
    expect(JSON.stringify(prisma.auditLog.create.mock.calls)).not.toContain(tenant.name);
  });

  it('rotates the refresh token and revokes only the current session on logout', async () => {
    const passwordHash = await argon2.hash(password);
    prisma.tenant.findUnique.mockResolvedValue(tenant);
    prisma.user.findFirst.mockResolvedValue(operatorUser({ passwordHash }));
    prisma.user.update.mockResolvedValue(undefined);
    const agent = request.agent(app.getHttpServer());
    await agent
      .post('/api/auth/login')
      .send({ tenant_code: tenantCode, identifier: email, password })
      .expect(201);

    const created = prisma.session.create.mock.calls[0][0].data;
    prisma.session.findFirst.mockResolvedValue({
      id: created.id,
      refreshTokenHash: created.refreshTokenHash,
      user: operatorUser(),
    });
    const refreshResponse = await agent.post('/api/auth/refresh').expect(201);
    expect(refreshResponse.body.user.tenant_name).toBe(tenant.name);
    expect(prisma.tenant.findUnique).toHaveBeenCalledTimes(1);
    expect(refreshResponse.headers['set-cookie']).toEqual(
      expect.arrayContaining([expect.stringMatching(/^poolduck_refresh=/)]),
    );
    expect(prisma.session.updateMany).toHaveBeenCalledWith({
      where: {
        id: created.id, tenantId, userId,
        refreshTokenHash: created.refreshTokenHash,
        revokedAt: null, expiresAt: { gt: expect.any(Date) },
      },
      data: {
        refreshTokenHash: expect.not.stringMatching(
          `^${created.refreshTokenHash}$`,
        ),
        lastUsedAt: expect.any(Date),
      },
    });

    await agent.post('/api/auth/logout').expect(201).expect({ status: 'ok' });
    expect(prisma.session.updateMany).toHaveBeenCalledWith({
      where: {
        id: created.id,
        refreshTokenHash: expect.any(String),
        revokedAt: null,
      },
      data: { revokedAt: expect.any(Date) },
    });
  });

  function operatorUser(overrides: Record<string, unknown> = {}) {
    return {
      id: userId,
      tenantId,
      username,
      email,
      passwordHash: DUMMY_TEST_HASH,
      role: 'operator',
      status: 'active',
      mustChangePassword: false,
      tenant,
      ...overrides,
    };
  }

  function managerUser(overrides: Record<string, unknown> = {}) {
    return {
      id: userId,
      tenantId,
      username: null,
      email,
      passwordHash: DUMMY_TEST_HASH,
      role: 'tenant_manager',
      status: 'active',
      mustChangePassword: false,
      tenant,
      ...overrides,
    };
  }

  function moduleToken(input: {
    userId: string;
    tenantId: string;
    role: string;
    includeSession?: boolean;
  }) {
    const jwtService = app.get(JwtService);
    return jwtService.sign({
      sub: input.userId,
      user_id: input.userId,
      tenant_id: input.tenantId,
      role: input.role,
      token_type: 'access',
      ...(input.includeSession === false ? {} : { session_id: sessionId }),
    });
  }
});
