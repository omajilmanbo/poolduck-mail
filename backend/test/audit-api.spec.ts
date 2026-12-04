import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma.service';

describe('Audit API role and tenant boundary', () => {
  let app: INestApplication;
  let jwt: JwtService;
  const prisma = {
    user: { findFirst: jest.fn() },
    auditLog: { findMany: jest.fn(), create: jest.fn().mockResolvedValue(undefined) },
  };
  const managerId = 'tenant-manager-1';
  const actorId = '44444444-4444-4444-8444-444444444444';
  const exportPath = '/api/audit-logs/export';
  const dates = { created_from: '2026-11-01T00:00:00.000Z', created_to: '2026-12-02T00:00:00.000Z' };

  beforeAll(async () => {
    process.env.JWT_SECRET = 'audit-api-secret';
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService).useValue(prisma).compile();
    app = module.createNestApplication();
    jwt = module.get(JwtService);
    await app.init();
  });
  afterAll(async () => app.close());
  beforeEach(() => {
    jest.clearAllMocks();
    prisma.user.findFirst.mockImplementation(({ where }: { where: { id: string; tenantId: string } }) =>
      Promise.resolve({ id: where.id, tenantId: where.tenantId, email: 'user@example.local', role: where.id === managerId ? 'tenant_manager' : 'operator', status: 'active', tenant: { tenantCode: '10CA000001', status: 'active' } }),
    );
  });

  it('forbids operator and constrains tenant_manager query to its token tenant', async () => {
    await request(app.getHttpServer()).get('/api/audit-logs').set('Authorization', `Bearer ${token('operator-1', 'operator')}`).expect(403);

    prisma.auditLog.findMany.mockResolvedValue([]);
    await request(app.getHttpServer()).get('/api/audit-logs').set('Authorization', `Bearer ${token('tenant-manager-1', 'tenant_manager')}`).expect(200).expect({ items: [], next_cursor: null });
    expect(prisma.auditLog.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ tenantId: 'tenant-1' }),
    }));
  });

  it('exports the exact actor and other filters inside the authenticated tenant', async () => {
    prisma.auditLog.findMany.mockResolvedValue([]);
    await request(app.getHttpServer()).get(exportPath)
      .set('Authorization', `Bearer ${token(managerId, 'tenant_manager')}`)
      .query({ ...dates, action: 'auth.login', result: 'success', resource_type: 'user', actor_user_id: actorId })
      .expect(200).expect('Content-Type', /text\/csv/)
      .expect('Content-Disposition', /attachment; filename="audit-logs.csv"/);

    expect(prisma.auditLog.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        tenantId: 'tenant-1',
        createdAt: { gte: new Date(dates.created_from), lte: new Date(dates.created_to) },
        action: { contains: 'auth.login', mode: 'insensitive' },
        result: 'success',
        resourceType: 'user',
        actorUserId: actorId,
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 5000,
    }));
  });

  it.each([
    ['malformed actor', { actor_user_id: 'invalid' }],
    ['empty actor', { actor_user_id: '' }],
    ['repeated actor', { actor_user_id: [actorId, actorId] }],
    ['tenant override', { tenant_id: 'tenant-2' }],
    ['pagination cursor', { cursor: 'synthetic' }],
    ['pagination limit', { limit: 1 }],
    ['missing end', { created_to: undefined }],
    ['impossible calendar end', { created_from: '2026-02-10T00:00:00.000Z', created_to: '2026-02-31T00:00:00.000Z' }],
    ['unparseable ISO end', { created_to: '2026-W48-1' }],
    ['inverted range', { created_to: '2026-10-31T00:00:00.000Z' }],
    ['range exceeding 31 days', { created_to: '2026-12-02T00:00:00.001Z' }],
  ])('rejects export with %s before querying data', async (_case, params) => {
    await request(app.getHttpServer()).get(exportPath)
      .set('Authorization', `Bearer ${token(managerId, 'tenant_manager')}`)
      .query({ ...dates, ...params }).expect(400);
    expect(prisma.auditLog.findMany).not.toHaveBeenCalled();
  });

  it('forbids operators from exporting an actor-filtered CSV', async () => {
    await request(app.getHttpServer()).get(exportPath)
      .set('Authorization', `Bearer ${token('operator-1', 'operator')}`)
      .query({ ...dates, actor_user_id: actorId }).expect(403);
    expect(prisma.auditLog.findMany).not.toHaveBeenCalled();
  });

  function token(userId: string, role: string) {
    return jwt.sign({ sub: userId, user_id: userId, tenant_id: 'tenant-1', role,
      session_id: '44444444-4444-4444-8444-444444444444', token_type: 'access' });
  }
});
