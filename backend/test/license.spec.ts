import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma.service';
import { LicenseService } from '../src/license/license.service';

describe('License API', () => {
  let app: INestApplication;
  let jwtService: JwtService;
  let licenseService: LicenseService;
  let prisma: {
    user: {
      findFirst: jest.Mock;
    };
    subscription: {
      findUnique: jest.Mock;
    };
  };

  const tenantId = '11111111-1111-4111-8111-111111111111';
  const otherTenantId = '22222222-2222-4222-8222-222222222222';
  const userId = '33333333-3333-4333-8333-333333333333';
  const email = 'operator@example.local';
  const endAt = new Date(Date.now() + 86_400_000);

  beforeAll(() => {
    process.env.JWT_SECRET = 'license-spec-secret';
    process.env.JWT_ACCESS_TOKEN_TTL_SECONDS = '86400';
  });

  beforeEach(async () => {
    prisma = {
      user: {
        findFirst: jest.fn(),
      },
      subscription: {
        findUnique: jest.fn(),
      },
    };

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .compile();

    app = moduleFixture.createNestApplication();
    jwtService = moduleFixture.get(JwtService);
    licenseService = moduleFixture.get(LicenseService);
    await app.init();
  });

  afterEach(async () => {
    jest.useRealTimers();
    await app.close();
  });

  describe.each(['operator', 'tenant_manager'])('with a %s session', (role) => {
    it.each([
      ['trial', true],
      ['active', true],
      ['expired', false],
      ['suspended', false],
    ])('returns only the authorized fields for %s', async (status, canSend) => {
      prisma.user.findFirst.mockResolvedValue(currentUser(role));
      prisma.subscription.findUnique.mockResolvedValue({ status, plan: 'mvp', endAt });

      const response = await request(app.getHttpServer())
        .get('/api/license/check')
        .set('Authorization', `Bearer ${accessToken(role)}`)
        .expect(200);

      if (role === 'operator') {
        expect(response.body).toEqual({ status, can_send: canSend });
      } else {
        expect(response.body).toEqual({
          status,
          plan: 'mvp',
          end_at: endAt.toISOString(),
          expired_at: endAt.toISOString(),
          grace_period: null,
          can_send: canSend,
        });
      }
      expect(response.headers['cache-control']).toBe('no-store');
    });
  });

  it('GET /api/license/check should reject unauthenticated requests', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/license/check')
      .expect(401);

    expect(response.body).toMatchObject({
      code: 'UNAUTHORIZED',
      message: '未认证',
    });
    expect(prisma.subscription.findUnique).not.toHaveBeenCalled();
  });

  it.each([
    ['2026-07-22T08:59:59.999Z', true],
    ['2026-07-22T09:00:00.000Z', false],
  ])('treats end_at boundary %s as can_send=%s in UTC', async (now, canSend) => {
    jest.useFakeTimers().setSystemTime(new Date(now));
    prisma.user.findFirst.mockResolvedValue(currentUser());
    const boundary = new Date('2026-07-22T09:00:00.000Z');
    prisma.subscription.findUnique.mockResolvedValue({
      status: 'active',
      plan: 'mvp',
      endAt: boundary,
    });

    const response = await request(app.getHttpServer())
      .get('/api/license/check')
      .set('Authorization', `Bearer ${accessToken()}`)
      .expect(200);

    expect(response.body).toEqual({
      status: canSend ? 'active' : 'expired',
      can_send: canSend,
    });
  });

  it.each(['operator', 'tenant_manager'])(
    'ignores a requested tenant and role for a %s account',
    async (role) => {
      prisma.user.findFirst.mockResolvedValue(currentUser(role));
      prisma.subscription.findUnique.mockImplementation(async ({ where }) =>
        where.tenantId === tenantId
          ? { status: 'active', plan: 'own-tenant-plan', endAt }
          : { status: 'suspended', plan: 'other-tenant-plan', endAt },
      );

      const response = await request(app.getHttpServer())
        .get('/api/license/check')
        .query({ tenant_id: otherTenantId, role: 'tenant_manager' })
        .set('Authorization', `Bearer ${accessToken('tenant_manager')}`)
        .expect(200);

      if (role === 'operator') {
        expect(response.body).toEqual({ status: 'active', can_send: true });
      } else {
        expect(response.body).toMatchObject({ status: 'active', plan: 'own-tenant-plan', can_send: true });
      }
      expect(prisma.user.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: userId, tenantId, sessions: { some: expect.objectContaining({
          tenantId, userId, revokedAt: null,
        }) } },
      }));
      expect(prisma.subscription.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { tenantId } }));
    },
  );

  it('LicenseService canSendForStatus should be reusable by later scan and mail APIs', () => {
    expect(licenseService.canSendForStatus('trial')).toBe(true);
    expect(licenseService.canSendForStatus('active')).toBe(true);
    expect(licenseService.canSendForStatus('expired')).toBe(false);
    expect(licenseService.canSendForStatus('suspended')).toBe(false);
    expect(licenseService.canSendForStatus('unknown')).toBe(false);
  });

  function accessToken(role = 'operator') {
    return jwtService.sign({
      sub: userId,
      user_id: userId,
      tenant_id: tenantId,
      role,
      session_id: '44444444-4444-4444-8444-444444444444',
      token_type: 'access',
    });
  }

  function currentUser(role = 'operator') {
    return {
      id: userId,
      tenantId,
      email,
      role,
      status: 'active',
      tenant: { tenantCode: '10CA000001', status: 'active' },
    };
  }
});
