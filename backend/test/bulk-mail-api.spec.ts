import { ForbiddenException, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { createHmac, randomUUID } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import request from 'supertest';
import { AuditModule } from '../src/audit/audit.module';
import { AuthModule } from '../src/auth/auth.module';
import { BulkMailController } from '../src/bulk-mail/bulk-mail.controller';
import { BulkMailService } from '../src/bulk-mail/bulk-mail.service';
import { BulkMailConfirmDto, BulkMailPreviewDto } from '../src/bulk-mail/dto';
import * as stagingBulk from '../src/bulk-mail/staging-bulk-config';
import { LocationAccessService } from '../src/location-access/location-access.service';
import { LocationAccessModule } from '../src/location-access/location-access.module';
import { PrismaModule } from '../src/prisma.module';
import { PrismaService } from '../src/prisma.service';

const user = {
  tenant_id: randomUUID(), user_id: randomUUID(), role: 'operator', username: 'test', email: null,
};
const sites = [{ id: randomUUID(), name: 'East' }, { id: randomUUID(), name: 'West' }];
const people = [0, 0, 1].map((site, index) => ({
  id: randomUUID(), personName: 'Person ' + index, locationId: sites[site].id,
  location: sites[site], email: (index === 0 ? 'other' : 'shared') + '@example.test',
}));
const draft = { subject: 'Friday hours', body: 'First line\nSecond line', person_ids: people.map(p => p.id) };

function setup() {
  const db = {
    $transaction: jest.fn(), $queryRaw: jest.fn().mockResolvedValue([]), $executeRawUnsafe: jest.fn(),
    mockMailQuota: { findUnique: jest.fn().mockResolvedValue({ addressesPerMinute: 100, addressesPerDay: 1000 }) },
    user: { findFirst: jest.fn().mockResolvedValue({ id: user.user_id }) },
    subscription: { findFirst: jest.fn().mockResolvedValue({ tenantId: user.tenant_id }) },
    personMapping: { findMany: jest.fn().mockResolvedValue(people) },
    location: { findMany: jest.fn().mockResolvedValue([]) },
    bulkMailConsent: { findMany: jest.fn().mockResolvedValue(people.map(p => ({
      personId: p.id, email: p.email, locationId: p.locationId,
    }))) },
    bulkMailBatch: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(), updateMany: jest.fn() },
    bulkMailRecipient: { createMany: jest.fn() },
    bulkMailGroup: { createMany: jest.fn(), updateMany: jest.fn() },
    auditLog: { create: jest.fn() },
  };
  db.$transaction.mockImplementation(fn => fn(db));
  const prisma = db as unknown as PrismaService;
  return { db, service: new BulkMailService(prisma, new LocationAccessService(prisma, {} as never)) };
}

describe('bulk mail preview, confirmation and records', () => {
  const env = process.env;
  beforeEach(() => {
    process.env = { ...env, APP_ENV: 'test', MAIL_PROVIDER: 'mock', REAL_MAIL_SEND_ENABLED: 'false' };
  });
  afterEach(() => { jest.restoreAllMocks(); process.env = env; });

  it('applies tenant JWT, role and input allowlists to the HTTP endpoints', async () => {
    const { db } = setup();
    const fixture = await Test.createTestingModule({
      imports: [AuthModule, AuditModule, LocationAccessModule, PrismaModule],
      controllers: [BulkMailController], providers: [BulkMailService],
    }).overrideProvider(PrismaService).useValue(db).compile();
    const app = fixture.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    try {
      const http = request(app.getHttpServer());
      await http.get('/api/bulk-mail/recipients').expect(401);
      await http.get('/api/bulk-mail/availability').expect(401);
      const token = fixture.get(JwtService).sign({ sub: user.user_id, user_id: user.user_id,
        tenant_id: user.tenant_id, role: user.role,
        session_id: '44444444-4444-4444-8444-444444444444', token_type: 'access' });
      const auth = 'Bearer ' + token;
      const current = { id: user.user_id, role: user.role, tenantId: user.tenant_id, status: 'active',
        username: 'test', tenant: { tenantCode: 'TEST123456', status: 'active' } };
      db.user.findFirst.mockResolvedValue({ ...current, role: 'platform_admin' });
      await http.get('/api/bulk-mail/records').set('Authorization', auth).expect(403);
      await http.get('/api/bulk-mail/availability').set('Authorization', auth).expect(403);
      for (const role of ['tenant_manager', 'operator']) {
        db.user.findFirst.mockResolvedValue({ ...current, role });
        process.env.APP_ENV = 'staging';
        await http.get('/api/bulk-mail/availability').set('Authorization', auth)
          .expect('Cache-Control', 'no-store').expect(200, { available: true });
        process.env.APP_ENV = 'production';
        await http.get('/api/bulk-mail/availability').set('Authorization', auth)
          .expect('Cache-Control', 'no-store').expect(200, { available: false });
      }
      expect(db.$transaction).not.toHaveBeenCalled();
      expect(db.location.findMany).not.toHaveBeenCalled();
      expect(db.personMapping.findMany).not.toHaveBeenCalled();
      db.user.findFirst.mockResolvedValue(current);
      process.env.APP_ENV = 'staging';
      await http.get('/api/bulk-mail/recipients').set('Authorization', auth).expect(200, { locations: [], delivery_mode: 'mock' });
      await http.post('/api/bulk-mail/preview').set('Authorization', auth)
        .send({ ...draft, tenant_id: randomUUID() }).expect(400);
      await http.post('/api/bulk-mail/confirm').set('Authorization', auth)
        .send({ preview_id: 'sample', subject: 'different' }).expect(400);
      await http.get('/api/bulk-mail/records/invalid/content').set('Authorization', auth).expect(400);
      expect(db.bulkMailBatch.create).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it.each([['mock', 'false'], ['oci_email_delivery_https', 'true']])(
    'opens the workspace with %s scans and routes only the authorized operator to grouped OCI', async (provider, enabled) => {
      // Mount only business routes. No scan client, provider or worker exists in this HTTP fixture.
      const { db } = setup();
      const pair = people.slice(0, 2);
      const scope = { tenantId: user.tenant_id, actorId: user.user_id, locationId: sites[0].id,
        recipients: pair.map(p => ({ personId: p.id, email: p.email })) };
      Object.assign(process.env, {
        APP_ENV: 'staging', NODE_ENV: 'development', CI: 'false', MAIL_PROVIDER: provider, REAL_MAIL_SEND_ENABLED: enabled,
        STAGING_BULK_OCI_ENABLED: 'true', STAGING_BULK_OCI_SCOPE: JSON.stringify(scope), STAGING_BULK_OCI_MAX_MESSAGE_BYTES: '100000',
        OCI_EMAIL_REGION: 'ap-tokyo-1', OCI_EMAIL_MESSAGE_ID_DOMAIN: 'example.invalid',
        OCI_EMAIL_FROM_ADDRESS: 'sender@example.invalid', OCI_EMAIL_SENDER_COMPARTMENT_ID: 'ocid1.compartment.oc1..synthetic',
      });
      const grant = stagingBulk.stagingBulkScopeKey(scope) + ':' + randomUUID();
      db.personMapping.findMany.mockResolvedValue(pair);
      db.bulkMailConsent.findMany.mockResolvedValue(pair.map(p => ({
        personId: p.id, email: p.email, locationId: p.locationId, stagingGrantKey: grant,
      })));
      const current = { id: user.user_id, role: user.role, tenantId: user.tenant_id, status: 'active',
        tenant: { tenantCode: 'TEST123456', status: 'active' } };
      db.user.findFirst.mockResolvedValue(current);
      db.location.findMany.mockResolvedValue([{ ...sites[0], personMappings: pair }]);
      const fixture = await Test.createTestingModule({
        imports: [AuthModule, AuditModule, LocationAccessModule, PrismaModule],
        controllers: [BulkMailController], providers: [BulkMailService],
      }).overrideProvider(PrismaService).useValue(db).compile();
      const app = fixture.createNestApplication();
      await app.init();
      try {
        const client = request(app.getHttpServer());
        const token = fixture.get(JwtService).sign({ sub: user.user_id, user_id: user.user_id, tenant_id: user.tenant_id,
          role: user.role, session_id: randomUUID(), token_type: 'access' });
        const auth = 'Bearer ' + token;
        const path = '/api/bulk-mail';
        await client.get(path + '/availability').set('Authorization', auth).expect(200, { available: true });
        const tree = await client.get(path + '/recipients').set('Authorization', auth).expect(200);
        expect(tree.body.locations[0].people.map((p: {id: string}) => p.id)).toEqual(scope.recipients.map(p => p.personId));
        expect(db.location.findMany.mock.calls[0][0].where).toMatchObject({ tenantId: scope.tenantId, id: scope.locationId });
        await client.get(path + '/records').set('Authorization', auth).expect(200, { records: [], next_cursor: null });
        const mail = { subject: '[POOLDUCK TEST] Fiction', body: 'Fiction', person_ids: pair.map(p => p.id) };
        const preview = await client.post(path + '/preview').set('Authorization', auth).send(mail).expect(201);
        expect(preview.body.delivery_mode).toBe('staging_oci');
        const confirm = { preview_id: preview.body.preview_id, delivery_mode: preview.body.delivery_mode };
        const batch = await client.post(path + '/confirm').set('Authorization', auth).send(confirm).expect(201);
        db.bulkMailBatch.findFirst.mockResolvedValueOnce({ id: batch.body.id });
        await client.post(path + '/confirm').set('Authorization', auth).send(confirm).expect(201, batch.body);
        expect(db.bulkMailBatch.create).toHaveBeenCalledTimes(1);
        expect(db.bulkMailGroup.createMany.mock.calls[0][0].data).toEqual([expect.objectContaining({ status: 'oci_queued' })]);

        delete process.env.OCI_EMAIL_FROM_ADDRESS;
        await client.get(path + '/availability').set('Authorization', auth).expect(200, { available: true });
        await client.get(path + '/recipients').set('Authorization', auth).expect(200, tree.body);
        await client.get(path + '/records').set('Authorization', auth).expect(200);
        await client.post(path + '/preview').set('Authorization', auth).send(mail).expect(503);
        await client.post(path + '/confirm').set('Authorization', auth).send(confirm).expect(503);
        process.env.OCI_EMAIL_FROM_ADDRESS = 'sender@example.invalid';

        // The same user no longer matches the scoped route after its actor is changed.
        process.env.STAGING_BULK_OCI_SCOPE = JSON.stringify({ ...scope, actorId: randomUUID() });
        await client.get(path + '/recipients').set('Authorization', auth).expect(200);
        await client.get(path + '/records').set('Authorization', auth).expect(200);
        await client.post(path + '/confirm').set('Authorization', auth).send(confirm).expect(409);
        if (provider === 'mock') {
          const result = await client.post(path + '/preview').set('Authorization', auth).send(mail).expect(201);
          expect(result.body.delivery_mode).toBe('mock');
        } else {
          const denied = await client.post(path + '/preview').set('Authorization', auth).send(mail).expect(403);
          expect(denied.body.code).toBe('BULK_DELIVERY_UNAVAILABLE');
        }
        expect(db.bulkMailBatch.create).toHaveBeenCalledTimes(1);
      } finally { await app.close(); }
    });

  function stagingSetup() {
    const { db, service } = setup();
    process.env.APP_ENV = 'staging';
    const pair = people.slice(0, 2);
    const selected = pair.map(p => ({ personId: p.id, email: p.email }));
    const config = { tenantId: user.tenant_id, actorId: user.user_id, locationId: sites[0].id,
      recipients: selected, routeKey: 'a'.repeat(64), maxMessageBytes: 2_000_000 } as
      NonNullable<ReturnType<typeof stagingBulk.readStagingBulkConfig>>;
    const grantKey = stagingBulk.stagingBulkScopeKey(config) + ':' + randomUUID();
    process.env.STAGING_BULK_OCI_ENABLED = 'true';
    process.env.STAGING_BULK_OCI_SCOPE = JSON.stringify(config);
    const consents = pair.map(p => ({ personId: p.id, email: p.email, locationId: p.locationId, stagingGrantKey: grantKey }));
    const setting = jest.spyOn(stagingBulk, 'readStagingBulkConfig').mockReturnValue(config);
    db.personMapping.findMany.mockResolvedValue(pair);
    db.bulkMailConsent.findMany.mockResolvedValue(consents);
    const realDraft = { ...draft, person_ids: pair.map(p => p.id), subject: '[POOLDUCK TEST] Fictional notice' };
    return { db, service, config, setting, consents, pair, realDraft };
  }

  it('binds a new real preview to the exact account, content and one unsplit group; a second preview can form a new batch', async () => {
    const { db, service, realDraft, config } = stagingSetup();
    db.mockMailQuota.findUnique.mockResolvedValue({ addressesPerMinute: 1, addressesPerDay: 1 });
    const first = await service.preview(user, realDraft);
    expect(first).toMatchObject({ delivery_mode: 'staging_oci', address_count: 2 });
    expect(db.bulkMailBatch.create).not.toHaveBeenCalled();
    await expect(service.confirm(user, first.preview_id)).rejects.toThrow();
    await expect(service.confirm(user, first.preview_id, 'mock')).rejects.toThrow();
    const submitted = await service.confirm(user, first.preview_id, 'staging_oci');
    const batch = db.bulkMailBatch.create.mock.calls[0][0].data;
    expect(batch).toMatchObject({ deliveryMode: 'oci', actorId: user.user_id, tenantId: user.tenant_id,
      routeKey: expect.any(String), subject: realDraft.subject, body: realDraft.body });
    expect(batch.routeKey).not.toEqual(config.routeKey);
    expect(db.bulkMailGroup.createMany.mock.calls[0][0].data).toEqual([expect.objectContaining({ status: 'oci_queued' })]);
    expect(db.mockMailQuota.findUnique).not.toHaveBeenCalled();
    db.bulkMailBatch.findFirst.mockResolvedValueOnce({ id: submitted.id, deliveryMode: 'oci' });
    expect(await service.confirm(user, first.preview_id, 'staging_oci')).toEqual(submitted);
    const second = await service.preview(user, realDraft);
    expect((await service.confirm(user, second.preview_id, 'staging_oci')).id).not.toEqual(submitted.id);
    expect(db.bulkMailBatch.create).toHaveBeenCalledTimes(2);
  });

  it('rejects stale real and legacy mock previews across configuration or consent changes', async () => {
    const { db, service, config, setting, realDraft, consents } = stagingSetup();
    setting.mockReturnValue(null);
    const mock = await service.preview(user, realDraft);
    // Reproduce the original 031 signed wire format before a delivery mode existed.
    const original = JSON.parse(inflateRawSync(Buffer.from(mock.preview_id.split('.')[0], 'base64url')).toString());
    delete original.deliveryMode;
    const payload = deflateRawSync(JSON.stringify(original)).toString('base64url');
    const mac = createHmac('sha256', process.env.JWT_SECRET!).update(JSON.stringify([
      'bulk-mail-v1', 'preview', user.tenant_id, user.user_id, user.role, payload,
    ])).digest('base64url');
    const legacyToken = payload + '.' + mac;
    setting.mockReturnValue(config);
    for (const token of [mock.preview_id, legacyToken]) {
      await expect(service.confirm(user, token)).rejects.toThrow();
      await expect(service.confirm(user, token, 'staging_oci')).rejects.toThrow();
    }
    const pending = await service.preview(user, realDraft);
    setting.mockReturnValue(null);
    await expect(service.confirm(user, pending.preview_id, 'staging_oci')).rejects.toThrow();
    setting.mockReturnValue(config);
    const replacement = stagingBulk.stagingBulkScopeKey(config) + ':' + randomUUID();
    db.bulkMailConsent.findMany.mockResolvedValue(consents.map(row => ({ ...row, stagingGrantKey: replacement })));
    await expect(service.confirm(user, pending.preview_id, 'staging_oci')).rejects.toThrow();
    expect(db.bulkMailBatch.create).not.toHaveBeenCalled();
    setting.mockReturnValue(null);
    await expect(service.confirm(user, legacyToken)).resolves.toEqual({ id: original.id });
  });

  it('rejects an unapproved person, changed raw address, missing grant or wrong subject without creating a batch', async () => {
    const { db, service, realDraft, consents, pair } = stagingSetup();
    await expect(service.preview(user, { ...realDraft, subject: 'Fictional notice' })).rejects.toThrow();
    db.personMapping.findMany.mockResolvedValueOnce([{ ...pair[0], email: pair[0].email.toUpperCase() }, pair[1]]);
    await expect(service.preview(user, realDraft)).rejects.toThrow();
    db.personMapping.findMany.mockResolvedValueOnce([pair[0], people[2]]);
    await expect(service.preview(user, { ...realDraft, person_ids: [pair[0].id, people[2].id] })).rejects.toThrow();
    db.bulkMailConsent.findMany.mockResolvedValueOnce(consents.map(row => ({ ...row, stagingGrantKey: null })));
    await expect(service.preview(user, realDraft)).rejects.toThrow();
    expect(db.bulkMailBatch.create).not.toHaveBeenCalled();
  });

  it('keeps other sessions on mock and restricts the real recipient tree to the configured, authorized records', async () => {
    const { db, service, config, realDraft } = stagingSetup();
    const restricted = await service.recipients(user);
    expect(restricted.delivery_mode).toEqual('staging_oci');
    const tree = db.location.findMany.mock.calls[0][0];
    expect(tree.where).toMatchObject({ id: config.locationId, tenantId: config.tenantId,
      operatorLocationAssignments: { some: { operatorId: user.user_id } } });
    expect(new Set(tree.select.personMappings.where.id.in)).toEqual(new Set(config.recipients.map(p => p.personId)));
    for (const other of [{ ...user, user_id: randomUUID() }, { ...user, tenant_id: randomUUID() }]) {
      expect((await service.recipients(other)).delivery_mode).toEqual('mock');
      expect((await service.preview(other, realDraft)).delivery_mode).toEqual('mock');
    }
  });

  it('preserves the approved address spelling and requires the full grant even for a single recipient', async () => {
    const { db, service, config, setting, realDraft, consents, pair } = stagingSetup();
    const email = pair[0].email.toUpperCase();
    const current = { ...config, recipients: [{ personId: pair[0].id, email }, config.recipients[1]] };
    setting.mockReturnValue(current);
    const marker = stagingBulk.stagingBulkScopeKey(current) + ':' + randomUUID();
    const fullGrant = consents.map(row => ({ ...row, stagingGrantKey: marker }));
    db.personMapping.findMany.mockResolvedValue([{ ...pair[0], email }]);
    db.bulkMailConsent.findMany.mockResolvedValueOnce(fullGrant.slice(0, 1)).mockResolvedValue(fullGrant);
    const selected = { ...realDraft, person_ids: [pair[0].id] };
    await expect(service.preview(user, selected)).rejects.toThrow();
    const preview = await service.preview(user, selected);
    expect(preview).toMatchObject({ person_count: 1, address_count: 1 });
    await service.confirm(user, preview.preview_id, 'staging_oci');
    expect(db.bulkMailRecipient.createMany.mock.calls[0][0].data).toEqual([expect.objectContaining({ email })]);
  });

  it('rejects invalid enabled configuration without silently creating a mock batch', async () => {
    const { db, service, realDraft, setting } = stagingSetup();
    setting.mockImplementation(() => { throw new Error('STAGING_BULK_SCOPE_INVALID'); });
    await expect(service.recipients(user)).resolves.toHaveProperty('locations');
    expect(setting).not.toHaveBeenCalled();
    await expect(service.preview(user, realDraft)).rejects.toMatchObject({ status: 503 });
    expect(db.bulkMailBatch.create).not.toHaveBeenCalled();
  });

  it('shows two distinct addresses for three people, writes only on final confirmation, and replays the same batch', async () => {
    const { db, service } = setup();
    const preview = await service.preview(user, draft);
    expect(preview).toMatchObject({ person_count: 3, address_count: 2, subject: draft.subject, body: draft.body,
      locations: expect.arrayContaining([{ ...sites[0], count: 2 }, { ...sites[1], count: 1 }]) });
    expect(JSON.stringify(preview)).not.toContain('@example.test');
    const signedFields = JSON.parse(inflateRawSync(Buffer.from(preview.preview_id.split('.')[0], 'base64url')).toString());
    expect(JSON.stringify(signedFields)).not.toMatch(/@example.test|Person 0|East/);
    expect(db.bulkMailBatch.create).not.toHaveBeenCalled();
    const result = await service.confirm(user, preview.preview_id);
    expect(db.bulkMailGroup.createMany.mock.calls[0][0].data).toHaveLength(1);
    expect(db.bulkMailRecipient.createMany.mock.calls[0][0].data).toHaveLength(3);
    expect(db.subscription.findFirst.mock.calls[0][0].where).toMatchObject({
      tenantId: user.tenant_id, status: { in: ['trial', 'active'] },
      startAt: { lte: expect.any(Date) }, endAt: { gt: expect.any(Date) },
    });
    db.bulkMailBatch.findFirst.mockResolvedValue(result);
    expect(await service.confirm(user, preview.preview_id)).toEqual(result);
    expect(db.bulkMailBatch.create).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(db.auditLog.create.mock.calls)).not.toMatch(/@example.test|Friday hours|First line/);
  });

  it.each(['scope', 'changed address', 'consent', 'opt-out', 'subscription', 'actor'])(
    'requires a fresh eligible selection on confirm after a change in %s', async reason => {
      const { db, service } = setup();
      const { preview_id } = await service.preview(user, draft);
      if (reason === 'scope') db.personMapping.findMany.mockResolvedValue(people.slice(1));
      if (reason === 'changed address') {
        const updated = people.map(p => ({ ...p, email: 'new@example.test' }));
        db.personMapping.findMany.mockResolvedValue(updated);
        db.bulkMailConsent.findMany.mockResolvedValue(updated.map(p => ({ personId: p.id, ...p })));
      }
      if (reason === 'consent') db.bulkMailConsent.findMany.mockResolvedValue([]);
      if (reason === 'opt-out') db.$queryRaw.mockResolvedValue([{ blocked: 1 }]);
      if (reason === 'subscription') db.subscription.findFirst.mockResolvedValue(null);
      if (reason === 'actor') db.user.findFirst.mockResolvedValue(null);
      await expect(service.confirm(user, preview_id)).rejects.toThrow();
      expect(db.bulkMailBatch.create).not.toHaveBeenCalled();
    });

  it('rejects tampered, cross-actor, and cross-tenant previews before any writes', async () => {
    const { db, service } = setup();
    const { preview_id } = await service.preview(user, draft);
    for (const other of [{ ...user, tenant_id: randomUUID() }, { ...user, user_id: randomUUID() },
      { ...user, role: 'tenant_manager' }]) {
      await expect(service.confirm(other, preview_id)).rejects.toThrow();
    }
    await expect(service.confirm(user, preview_id + 'x')).rejects.toThrow();
    expect(db.bulkMailBatch.create).not.toHaveBeenCalled();
  });

  it('rejects message headers, address overrides, duplicate people, and editable fields on confirmation', async () => {
    const validation = { whitelist: true, forbidNonWhitelisted: true };
    const { db, service } = setup();
    for (const values of [{ tenant_id: randomUUID() }, { role: 'tenant_manager' }, { email: 'extra@example.test' },
      { subject: 'subject\r\nBcc: bad' }, { subject: 'x'.repeat(256) }, { body: ' \n  ' },
      { person_ids: [] }, { person_ids: [people[0].id, people[0].id] }, { person_ids: ['no-uuid'] }]) {
      const dto = plainToInstance(BulkMailPreviewDto, { ...draft, ...values });
      expect((await validate(dto, validation)).length).toBeGreaterThan(0);
    }
    const changed = plainToInstance(BulkMailConfirmDto, { preview_id: 'sample', body: 'different' });
    expect(await validate(changed, validation)).toHaveLength(1);
    await expect(service.preview(user, { ...draft, body: 'contains\0null' })).rejects.toThrow();
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('scopes the selection tree to active tenant locations, authorized assignments and active people', async () => {
    const { db, service } = setup();
    db.location.findMany.mockResolvedValue([{ ...sites[0], personMappings: [people[0]] }]);
    const tree = await service.recipients(user);
    expect(tree.locations[0].people).toEqual([{ id: people[0].id, name: people[0].personName }]);
    const treeQuery = db.location.findMany.mock.calls[0][0];
    expect(treeQuery.where).toMatchObject({ tenantId: user.tenant_id, status: 'active', deletedAt: null,
      operatorLocationAssignments: { some: { tenantId: user.tenant_id, operatorId: user.user_id } } });
    expect(treeQuery.select.personMappings).toMatchObject({
      where: { tenantId: user.tenant_id, status: 'active', deletedAt: null }, select: { id: true, personName: true },
    });
    await service.recipients({ ...user, role: 'tenant_manager' });
    expect(db.location.findMany.mock.calls[1][0].where).not.toHaveProperty('operatorLocationAssignments');
    db.personMapping.findMany.mockResolvedValue([]);
    await expect(service.preview(user, draft)).rejects.toThrow();
    expect(db.personMapping.findMany.mock.calls[0][0].where).toMatchObject({
      tenantId: user.tenant_id, status: 'active', deletedAt: null, location: { is: treeQuery.where },
    });
  });

  it('recovers the winning batch when another confirmation commits the same preview', async () => {
    const { db, service } = setup();
    const { preview_id } = await service.preview(user, draft);
    const winner = { id: JSON.parse(inflateRawSync(Buffer.from(preview_id.split('.')[0], 'base64url')).toString()).id };
    db.bulkMailBatch.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(winner);
    db.bulkMailBatch.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('concurrent insert', { code: 'P2002', clientVersion: 'test' }));
    await expect(service.confirm(user, preview_id)).resolves.toEqual(winner);
    expect(db.bulkMailBatch.create).toHaveBeenCalledTimes(1);
    expect(db.bulkMailGroup.createMany).not.toHaveBeenCalled();
  });

  it('splits 51 distinct addresses into stable, disjoint groups of 50 and 1', async () => {
    const { db, service } = setup();
    const rows = Array.from({ length: 51 }, (_, i) => ({ ...people[0], id: randomUUID(),
      email: String(i).padStart(2, '0') + '@example.test' }));
    rows.push({ ...rows[50], id: randomUUID() });
    db.personMapping.findMany.mockResolvedValue(rows);
    db.bulkMailConsent.findMany.mockResolvedValue(rows.map(p => ({ ...p, personId: p.id })));
    const preview = await service.preview(user, { ...draft, person_ids: rows.map(p => p.id) });
    expect(preview).toMatchObject({ person_count: 52, address_count: 51 });
    await service.confirm(user, preview.preview_id);
    const groups = db.bulkMailGroup.createMany.mock.calls[0][0].data;
    const snapshots: { groupId: string; email: string }[] = db.bulkMailRecipient.createMany.mock.calls[0][0].data;
    const addresses = groups.map((group: { id: string }) => new Set(snapshots.filter(p => p.groupId === group.id).map(p => p.email)));
    expect(addresses[0].size).toBe(50);
    expect([...addresses[1]]).toEqual([rows[50].email]);
    expect(addresses[0].has(rows[50].email)).toBe(false);
  });

  it('returns a safe retryable error when storage is unavailable without leaking driver arguments', async () => {
    const { db, service } = setup();
    db.$queryRaw.mockRejectedValue(new Error('driver failed selecting other@example.test'));
    await expect(service.preview(user, draft)).rejects.toMatchObject({ status: 503 });
    await expect(service.preview(user, draft)).rejects.not.toThrow(/@example.test/);
    expect(db.bulkMailBatch.create).not.toHaveBeenCalled();
  });

  it('expires an unsubmitted preview while allowing an authorized replay of a confirmed preview', async () => {
    const { db, service } = setup();
    jest.useFakeTimers();
    try {
      const { preview_id } = await service.preview(user, draft);
      jest.advanceTimersByTime(15 * 60 * 1000);
      await expect(service.confirm(user, preview_id)).rejects.toThrow();
      expect(db.bulkMailBatch.create).not.toHaveBeenCalled();
      const existing = { id: randomUUID() };
      db.bulkMailBatch.findFirst.mockResolvedValue(existing);
      await expect(service.confirm(user, preview_id)).resolves.toEqual(existing);
    } finally { jest.useRealTimers(); }
  });

  it('deselects unauthorized records in SQL for the list and both independent details', async () => {
    const { db, service } = setup();
    const id = randomUUID();
    await expect(service.records(user)).resolves.toEqual({ records: [], next_cursor: null });
    await expect(service.content(user, id)).rejects.toThrow();
    await expect(service.recipientsDetail(user, id)).rejects.toThrow();
    const scope = { tenantId: user.tenant_id, actorId: user.user_id,
      recipients: { every: { locationId: { in: [] } } } };
    expect(db.bulkMailBatch.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining(scope) }));
    for (const [args] of db.bulkMailBatch.findFirst.mock.calls) {
      expect(args.where).toMatchObject({ ...scope, id });
    }
  });

  it('keeps production, unknown environments and platform administrators outside the workspace', async () => {
    const { db, service } = setup();
    await expect(service.recipients({ ...user, role: 'platform_admin' })).rejects.toThrow(ForbiddenException);
    for (const environment of ['production', 'unknown']) {
      process.env.APP_ENV = environment;
      await expect(service.records(user)).rejects.toThrow();
      await expect(service.preview(user, draft)).rejects.toThrow();
      await expect(service.confirm(user, 'invalid')).rejects.toThrow();
    }
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('paginates by time and UUID, advertising stop only for still actionable records', async () => {
    const { db, service } = setup();
    const manager = { ...user, role: 'tenant_manager' };
    const createdAt = new Date();
    const rows = Array.from({length: 26}, (_, i) => ({
      id: randomUUID(), createdAt, stoppedAt: i === 1 ? createdAt : null, deliveryMode: i === 0 ? 'oci' : 'mock',
      eligibilityLossReason: i === 2 ? 'location_revoked' : null, _count: { groups: i === 3 ? 0 : 1 },
    }));
    db.bulkMailBatch.findMany.mockResolvedValueOnce(rows).mockResolvedValueOnce(rows.slice(25));
    const first = await service.records(manager);
    const last = rows[24];
    expect(first.records).toHaveLength(25);
    expect(first.records[0]).toEqual({ id: rows[0].id, created_at: createdAt.toISOString(), can_stop: true,
      delivery_mode: 'staging_oci' });
    expect(first.records[1].delivery_mode).toBe('mock');
    expect(first.records.slice(1, 4).map(row => row.can_stop)).toEqual([false, false, false]);
    const second = await service.records(manager, first.next_cursor!);
    expect(second.records).toHaveLength(1);
    expect(second.next_cursor).toBeNull();
    const query = db.bulkMailBatch.findMany.mock.calls[1][0];
    expect(query.where).toEqual({ tenantId: user.tenant_id, OR: [{ createdAt: { lt: createdAt } },
      { createdAt, id: { lt: last.id } }] });
    expect(query.select).toEqual({
      id: true, createdAt: true, deliveryMode: true, stoppedAt: true, eligibilityLossReason: true,
      _count: { select: { groups: { where: { status: { in: ['queued', 'processing', 'oci_queued', 'oci_processing'] } } } } },
    });
    await expect(service.records(manager, 'bad')).rejects.toThrow();
  });

  it('groups confirmed snapshots by their historical location, marks shared addresses across locations and masks every address', async () => {
    const { db, service } = setup();
    const id = randomUUID();
    db.bulkMailBatch.findFirst.mockResolvedValueOnce({ recipients: people.map(p => ({
      personId: p.id, personName: p.personName, email: p.email, locationId: p.locationId, locationName: p.location.name,
    })) }).mockResolvedValueOnce({ subject: draft.subject, body: draft.body });
    const { locations } = await service.recipientsDetail(user, id);
    expect(locations).toHaveLength(2);
    expect(locations[0].people.map(p => [p.email_masked, p.shared])).toEqual([
      ['o***r@example.test', false], ['s***d@example.test', true],
    ]);
    expect(locations[1].people[0].shared).toBe(true);
    expect(await service.content(user, id)).toEqual({ subject: draft.subject, body: draft.body });
    expect(db.personMapping.findMany).not.toHaveBeenCalled();
    expect(db.bulkMailBatch.findFirst.mock.calls[1][0].select).toEqual({ subject: true, body: true });
  });

  it('stops queued groups once while a subscription is suspended, leaving in-flight attempts to settle', async () => {
    const { db, service } = setup();
    const id = randomUUID();
    db.bulkMailBatch.findFirst.mockResolvedValue({ id });
    db.subscription.findFirst.mockResolvedValue(null);
    db.bulkMailBatch.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    await expect(service.stop(user, id)).resolves.toEqual({ id });
    await expect(service.stop(user, id)).resolves.toEqual({ id });
    expect(db.bulkMailGroup.updateMany).toHaveBeenCalledTimes(2);
    expect(db.bulkMailGroup.updateMany).toHaveBeenCalledWith({
      where: { tenantId: user.tenant_id, batchId: id, status: { in: ['queued', 'oci_queued'] } },
      data: { status: 'canceled', scheduledAt: null },
    });
    expect(db.subscription.findFirst).not.toHaveBeenCalled();
    expect(db.auditLog.create).toHaveBeenCalledTimes(1);
    db.bulkMailBatch.findFirst.mockResolvedValue(null);
    await expect(service.stop(user, id)).rejects.toThrow();
    expect(db.bulkMailBatch.updateMany).toHaveBeenCalledTimes(2);
  });
});
