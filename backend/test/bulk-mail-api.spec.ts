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
import { LocationAccessService } from '../src/location-access/location-access.service';
import { LocationAccessModule } from '../src/location-access/location-access.module';
import { parseMailProviderConfig } from '../src/mail-jobs/mail-provider.config';
import { PlatformAuthController } from '../src/platform/platform-auth.controller';
import { PlatformAuthService } from '../src/platform/platform-auth.service';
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

function addressRows(emails: string[], blocked: string[] = []) {
  return emails.map(raw => ({ raw, address_key: raw.trim().toLowerCase(),
    opted_out: blocked.includes(raw.trim().toLowerCase()) }));
}

function setup() {
  const db = {
    $transaction: jest.fn(), $queryRaw: jest.fn().mockImplementation((_query, _tenant, emails) =>
      Array.isArray(emails) ? addressRows(emails) : []), $executeRawUnsafe: jest.fn(),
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
      await http.get('/api/bulk-mail/recipients').set('Authorization', auth).expect(200, { locations: [] });
      await http.post('/api/bulk-mail/preview').set('Authorization', auth)
        .send({ ...draft, tenant_id: randomUUID() }).expect(400);
      await http.post('/api/bulk-mail/confirm').set('Authorization', auth)
        .send({ preview_id: 'sample', subject: 'different' }).expect(400);
      for (const route of ['preview', 'confirm']) {
        const body = route === 'preview' ? draft : { preview_id: 'sample' };
        await http.post('/api/bulk-mail/' + route).set('Authorization', auth)
          .send({ ...body, delivery_mode: 'mock' }).expect(400);
      }
      await http.get('/api/bulk-mail/records/invalid/content').set('Authorization', auth).expect(400);
      expect(db.bulkMailBatch.create).not.toHaveBeenCalled();
      configureOci();
      const preview = await http.post('/api/bulk-mail/preview').set('Authorization', auth).send(draft).expect(201);
      expect(preview.body).not.toHaveProperty('delivery_mode');
      const confirm = { preview_id: preview.body.preview_id };
      const receipt = await http.post('/api/bulk-mail/confirm').set('Authorization', auth).send(confirm).expect(201);
      expect(receipt.body).toEqual({ id: expect.any(String) });
      db.bulkMailBatch.findFirst.mockResolvedValueOnce(receipt.body);
      await http.post('/api/bulk-mail/confirm').set('Authorization', auth).send(confirm).expect(201, receipt.body);
      expect(db.bulkMailBatch.create).toHaveBeenCalledTimes(1);

      // A near-limit request keeps the original three fields. Per-person
      // versions travel only in the response and never enlarge the signed token.
      const many = Array.from({ length: 2500 }, () => ({ ...people[0], id: randomUUID() }));
      const largeDraft = { ...draft, person_ids: many.map(p => p.id) };
      expect(Buffer.byteLength(JSON.stringify(largeDraft))).toBeGreaterThan(95 * 1024);
      db.personMapping.findMany.mockResolvedValue(many);
      const large = await http.post('/api/bulk-mail/preview').set('Authorization', auth).send(largeDraft).expect(201);
      expect(large.body.selection_keys).toHaveLength(many.length);
      expect(large.body.address_count).toBe(1);
      const finalRequest = { preview_id: large.body.preview_id };
      expect(Buffer.byteLength(JSON.stringify(finalRequest))).toBeLessThan(100 * 1024);
      await http.post('/api/bulk-mail/confirm').set('Authorization', auth).send(finalRequest).expect(201);
    } finally { await app.close(); }
  });

  function configureOci() {
    // Business routes only, with synthetic values and no provider client or background worker.
    Object.assign(process.env, {
      APP_ENV: 'staging', NODE_ENV: 'development', CI: 'false', MAIL_PROVIDER: 'oci_email_delivery_https',
      REAL_MAIL_SEND_ENABLED: 'true', OCI_EMAIL_REGION: 'ap-tokyo-1', OCI_EMAIL_MESSAGE_ID_DOMAIN: 'example.invalid',
      OCI_EMAIL_FROM_ADDRESS: 'sender@example.invalid', OCI_EMAIL_SENDER_COMPARTMENT_ID: 'ocid1.compartment.oc1..synthetic',
    });
  }

  const actors = [user, { ...user, user_id: randomUUID(), tenant_id: randomUUID(), role: 'tenant_manager' }];

  // Use the same configuration factory as MailJobsModule, without constructing a provider or worker.
  function consoleMailMode() {
    return new PlatformAuthController({} as PlatformAuthService, parseMailProviderConfig(process.env)).mailMode();
  }

  it.each(['mock', 'oci_email_delivery_https'] as const)('matches console %s to both tenant roles', async provider => {
    if (provider === 'oci_email_delivery_https') configureOci();
    const consoleResponse = consoleMailMode();
    expect(consoleResponse).toStrictEqual({ mode: provider });
    const expectedBatchMode = consoleResponse.mode === 'mock' ? 'mock' : 'oci';
    const { db, service } = setup();
    for (const actor of actors) {
      expect(await service.recipients(actor)).toEqual({ locations: [] });
      const preview = await service.preview(actor, draft);
      expect(Object.keys(preview).sort()).toEqual(['address_count', 'body', 'locations', 'person_count', 'preview_id', 'selection_keys', 'subject']);
      expect(preview.locations).toHaveLength(2);
      expect(preview).toMatchObject({ person_count: 3, address_count: 2, subject: draft.subject });
      const due = await service.confirm(actor, preview.preview_id);
      expect(due).toEqual({ id: expect.any(String) });
      const data = db.bulkMailBatch.create.mock.lastCall[0].data;
      expect(data).toMatchObject({ tenantId: actor.tenant_id, actorId: actor.user_id, requiresLegacyConsent: false });
      expect(data.deliveryMode ?? 'mock').toBe(expectedBatchMode);
      expect(data).not.toHaveProperty('routeKey');
      expect(db.bulkMailGroup.createMany.mock.lastCall[0].data[0].status)
        .toBe(expectedBatchMode === 'oci' ? 'global_oci_queued' : 'queued');
      db.bulkMailBatch.findFirst.mockResolvedValueOnce(due);
      await expect(service.confirm(actor, preview.preview_id)).resolves.toEqual(due);
    }
    expect(db.bulkMailBatch.create).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['mock', 'true', 'MOCK_MAIL_CONFIG_CONFLICT'],
    ['oci_email_delivery_https', 'false', 'REAL_MAIL_SEND_DISABLED'],
  ])('rejects %s with REAL_MAIL_SEND_ENABLED=%s for the console configuration and both roles', async (provider, enabled, code) => {
    configureOci();
    const { db, service } = setup();
    const previews = await Promise.all(actors.map(actor => service.preview(actor, draft)));
    Object.assign(process.env, { MAIL_PROVIDER: provider, REAL_MAIL_SEND_ENABLED: enabled });
    expect(consoleMailMode).toThrow(new Error(code));
    for (const [i, actor] of actors.entries()) {
      await expect(service.recipients(actor)).resolves.toStrictEqual({ locations: [] });
      await expect(service.records(actor)).resolves.toStrictEqual({ records: [], next_cursor: null });
      for (const call of [() => service.preview(actor, draft), () => service.confirm(actor, previews[i].preview_id)]) {
        await expect(call()).rejects.toMatchObject({ status: 503, message: '群发投递配置暂不可用。' });
      }
    }
    expect(db.bulkMailBatch.create).not.toHaveBeenCalled();
  });

  it('keeps both versions able to authenticate receipts and requires a fresh preview across policies or modes', async () => {
    const { db, service } = setup();
    const mock = await service.preview(user, draft);
    const original = JSON.parse(inflateRawSync(Buffer.from(mock.preview_id.split('.').at(-2)!, 'base64url')).toString());
    function baselineSignature(purpose: string, payload: string) {
      return createHmac('sha256', process.env.JWT_SECRET!).update(JSON.stringify([
        'bulk-mail-v1', purpose, user.tenant_id, user.user_id, user.role, payload,
      ])).digest('base64url');
    }
    function tokenFor(value: unknown, purpose: string) {
      const payload = deflateRawSync(JSON.stringify(value)).toString('base64url');
      return payload + '.' + baselineSignature(purpose, payload);
    }
    const previousPeople = people.map(p => ({
      personId: p.id, personName: p.personName, locationId: p.locationId, locationName: p.location.name, email: p.email,
    }));
    const previousHash = baselineSignature('snapshot', JSON.stringify(previousPeople));
    expect(mock.preview_id).toBe(tokenFor(original, 'preview'));
    expect(original.snapshotHash).not.toBe(previousHash);
    original.snapshotHash = previousHash;
    delete original.deliveryMode;
    const legacyMock = tokenFor(original, 'preview');
    const retiredOci = 'oci.' + tokenFor({ ...original, deliveryMode: 'staging_oci' }, 'preview-oci');
    configureOci();
    for (const token of [mock.preview_id, legacyMock, retiredOci]) {
      await expect(service.confirm(user, token)).rejects.toMatchObject({ status: 409 });
    }
    const current = await service.preview(user, draft);
    const oci = JSON.parse(inflateRawSync(Buffer.from(current.preview_id.split('.')[1], 'base64url')).toString());
    expect(current.preview_id).toBe('global-oci.' + tokenFor(oci, 'preview-global-oci'));
    expect(oci.snapshotHash).not.toBe(previousHash);
    const legacyGlobal = 'global-oci.' + tokenFor({ ...original, deliveryMode: 'oci' }, 'preview-global-oci');
    await expect(service.confirm(user, legacyGlobal)).rejects.toMatchObject({ status: 409 });
    process.env.MAIL_PROVIDER = 'mock';
    process.env.REAL_MAIL_SEND_ENABLED = 'false';
    await expect(service.confirm(user, current.preview_id)).rejects.toMatchObject({ status: 409 });
    expect(db.bulkMailBatch.create).not.toHaveBeenCalled();
    await expect(service.confirm(user, legacyMock)).rejects.toMatchObject({ status: 409 });
    db.bulkMailBatch.findFirst.mockResolvedValue({ id: original.id });
    for (const prior of [legacyMock, legacyGlobal]) expect(await service.confirm(user, prior)).toEqual({ id: original.id });
    expect(db.bulkMailBatch.create).not.toHaveBeenCalled();
  });

  it('keeps reads available while an invalid global mail configuration prevents new work', async () => {
    const { db, service } = setup();
    configureOci();
    const { preview_id } = await service.preview(user, draft);
    delete process.env.OCI_EMAIL_FROM_ADDRESS;
    await expect(service.records(user)).resolves.toEqual({ records: [], next_cursor: null });
    await expect(service.recipients(user)).resolves.toEqual({ locations: [] });
    await expect(service.preview(user, draft)).rejects.toMatchObject({ status: 503 });
    await expect(service.confirm(user, preview_id)).rejects.toMatchObject({ status: 503 });
    expect(db.bulkMailBatch.create).not.toHaveBeenCalled();
  });

  it('preserves literal real addresses, allowing exact duplicates and rejecting ambiguous spellings', async () => {
    configureOci();
    const { db, service } = setup();
    const exact = people.map(p => ({ ...p, email: p.email.toUpperCase() }));
    db.personMapping.findMany.mockResolvedValue(exact);
    const preview = await service.preview(user, draft);
    expect(preview.address_count).toBe(2);
    const changed = [exact[0], exact[1], people[2]];
    db.personMapping.findMany.mockResolvedValue(changed);
    await expect(service.confirm(user, preview.preview_id)).rejects.toMatchObject({ status: 409 });
    await expect(service.preview(user, draft)).rejects.toMatchObject({ status: 409, response: { code: 'BULK_ADDRESS_CONFLICT' } });
    expect(db.bulkMailBatch.create).not.toHaveBeenCalled();
    db.personMapping.findMany.mockResolvedValue(exact);
    await service.confirm(user, preview.preview_id);
    expect(db.bulkMailRecipient.createMany.mock.calls[0][0].data.map((row: { email: string }) => row.email))
      .toEqual(exact.map(p => p.email));
  });

  it('shows two distinct addresses for three people, writes only on final confirmation, and replays the same batch', async () => {
    const { db, service } = setup();
    const preview = await service.preview(user, draft);
    expect(preview).toMatchObject({ person_count: 3, address_count: 2, subject: draft.subject, body: draft.body,
      locations: expect.arrayContaining([{ ...sites[0], count: 2 }, { ...sites[1], count: 1 }]) });
    expect(JSON.stringify(preview)).not.toContain('@example.test');
    const signedFields = JSON.parse(inflateRawSync(Buffer.from(preview.preview_id.split('.').at(-2)!, 'base64url')).toString());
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

  it.each(['scope', 'changed address', 'opt-out', 'subscription', 'actor'])(
    'requires a fresh eligible selection on confirm after a change in %s', async reason => {
      const { db, service } = setup();
      const { preview_id } = await service.preview(user, draft);
      if (reason === 'scope') db.personMapping.findMany.mockResolvedValue(people.slice(1));
      if (reason === 'changed address') {
        const updated = people.map(p => ({ ...p, email: 'new@example.test' }));
        db.personMapping.findMany.mockResolvedValue(updated);
      }
      if (reason === 'opt-out') db.$queryRaw.mockResolvedValue(addressRows(people.map(p => p.email), [people[0].email]));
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
    expect(tree.locations[0].people).toEqual([{ id: people[0].id, name: people[0].personName,
      eligibility: 'eligible', selection_key: expect.any(String) }]);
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

  it.each(['mock', 'oci'])('applies %s address and opt-out rules regardless of historical consent', async mode => {
    if (mode === 'oci') configureOci();
    const { db, service } = setup();
    const emails = ['ok@example.test', 'absent@example.test', 'invalid', 'STOP@example.test', ' padded@example.test '];
    const rows = emails.map((email, i) => ({ ...people[0], id: randomUUID(), email, personName: 'Person ' + i }));
    db.bulkMailConsent.findMany.mockResolvedValue([{ personId: rows[0].id, locationId: sites[0].id, email: rows[0].email }]);
    db.$queryRaw.mockImplementation((_query, _tenant, emails) => addressRows(emails, ['stop@example.test']));
    db.location.findMany.mockResolvedValue([{ ...sites[0], personMappings: rows }]);
    const statuses = ['eligible', 'eligible', 'invalid_address', 'opted_out', mode === 'oci' ? 'invalid_address' : 'eligible'];
    for (const role of ['operator', 'tenant_manager']) {
      const actor = { ...user, role };
      const tree = await service.recipients(actor);
      expect(tree.locations[0].people).toEqual(rows.map((p, i) => ({
        id: p.id, name: p.personName, eligibility: statuses[i],
        ...(statuses[i] === 'eligible' && { selection_key: expect.any(String) }),
      })));
      for (const [i, row] of rows.entries()) {
        db.personMapping.findMany.mockResolvedValue([row]);
        const attempt = service.preview(actor, { ...draft, person_ids: [row.id] });
        if (statuses[i] === 'eligible') await expect(attempt).resolves.toMatchObject({ person_count: 1, address_count: 1 });
        else await expect(attempt).rejects.toMatchObject({ status: 409 });
      }
    }
    expect(db.bulkMailBatch.create).not.toHaveBeenCalled();
  });

  it.each(['mock', 'oci'])('returns comparable opaque versions in request order when an address changes before the first %s preview', async mode => {
    if (mode === 'oci') configureOci();
    const { db, service } = setup();
    db.location.findMany.mockResolvedValue(sites.map(site => ({
      ...site, personMappings: people.filter(p => p.locationId === site.id),
    })));
    const tree = await service.recipients(user);
    const keys = tree.locations.flatMap(site => site.people.map(p => p.selection_key)).reverse();
    expect(keys).toEqual(people.map(() => expect.stringMatching(/^[A-Za-z0-9_-]{43}$/)));
    const selected = { ...draft, person_ids: people.map(p => p.id.toUpperCase()).reverse() };
    await expect(service.preview(user, selected)).resolves.toMatchObject({ person_count: 3, selection_keys: keys });
    for (const other of [{ ...user, user_id: randomUUID() }, { ...user, tenant_id: randomUUID() }]) {
      expect((await service.preview(other, selected)).selection_keys).not.toEqual(keys);
    }
    db.personMapping.findMany.mockResolvedValue(people.map((p, i) => i === 0 ? { ...p, email: 'updated@example.test' } : p));
    const changed = await service.preview(user, selected);
    expect(changed.selection_keys.slice(0, 2)).toEqual(keys.slice(0, 2));
    expect(changed.selection_keys[2]).not.toEqual(keys[2]);
    expect(JSON.stringify(changed)).not.toContain('@example.test');
    expect(db.bulkMailBatch.create).not.toHaveBeenCalled();
  });

  it('recovers the winning batch when another confirmation commits the same preview', async () => {
    const { db, service } = setup();
    const { preview_id } = await service.preview(user, draft);
    const winner = { id: JSON.parse(inflateRawSync(Buffer.from(preview_id.split('.').at(-2)!, 'base64url')).toString()).id };
    db.bulkMailBatch.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(winner);
    db.bulkMailBatch.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('concurrent insert', { code: 'P2002', clientVersion: 'test' }));
    await expect(service.confirm(user, preview_id)).resolves.toEqual(winner);
    expect(db.bulkMailBatch.create).toHaveBeenCalledTimes(1);
    expect(db.bulkMailGroup.createMany).not.toHaveBeenCalled();
  });

  it.each(['mock', 'oci'])('splits 51 distinct addresses into stable, disjoint %s groups of 50 and 1', async mode => {
    if (mode === 'oci') configureOci();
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
    expect(first.records[0]).toEqual({ id: rows[0].id, created_at: createdAt.toISOString(), can_stop: true });
    expect(first.records.slice(1, 4).map(row => row.can_stop)).toEqual([false, false, false]);
    const second = await service.records(manager, first.next_cursor!);
    expect(second.records).toHaveLength(1);
    expect(second.next_cursor).toBeNull();
    const query = db.bulkMailBatch.findMany.mock.calls[1][0];
    expect(query.where).toEqual({ tenantId: user.tenant_id, OR: [{ createdAt: { lt: createdAt } },
      { createdAt, id: { lt: last.id } }] });
    expect(query.select).toEqual({
      id: true, createdAt: true, stoppedAt: true, eligibilityLossReason: true,
      _count: { select: { groups: { where: { status: { in: ['queued', 'processing', 'oci_queued', 'oci_processing', 'global_oci_queued', 'global_oci_processing'] } } } } },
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
      where: { tenantId: user.tenant_id, batchId: id, status: { in: ['queued', 'oci_queued', 'global_oci_queued'] } },
      data: { status: 'canceled', scheduledAt: null },
    });
    expect(db.subscription.findFirst).not.toHaveBeenCalled();
    expect(db.auditLog.create).toHaveBeenCalledTimes(1);
    db.bulkMailBatch.findFirst.mockResolvedValue(null);
    await expect(service.stop(user, id)).rejects.toThrow();
    expect(db.bulkMailBatch.updateMany).toHaveBeenCalledTimes(2);
  });
});
