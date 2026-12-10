import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import argon2 from 'argon2';
import { Client } from 'pg';
import request from 'supertest';
import { PrismaService } from '../dist/prisma.service.js';
import { PlatformTenantsService } from '../dist/platform/platform-tenants.service.js';
import { PlatformAuditService } from '../dist/platform/platform-audit.service.js';
import { PlatformTenantPurgeService } from '../dist/platform/platform-tenant-purge.service.js';
import { RecordRetentionSchedulerService } from '../dist/retention/record-retention-scheduler.service.js';
import { RecordRetentionService } from '../dist/retention/record-retention.service.js';
import { BulkMailService } from '../dist/bulk-mail/bulk-mail.service.js';
import { BulkMailProcessor } from '../dist/bulk-mail/bulk-mail-processor.service.js';
import { MailJobsService } from '../dist/mail-jobs/mail-jobs.service.js';
import { LicenseService } from '../dist/license/license.service.js';
import { checkMockMailQuota } from '../dist/mail-jobs/mock-mail-quota.js';
import { LocationAccessService } from '../dist/location-access/location-access.service.js';
import { AuditService } from '../dist/audit/audit.service.js';
import { MockBulkMailProvider } from '../dist/bulk-mail/mock-bulk-mail.provider.js';
import { SandboxMailProvider } from '../dist/mail-jobs/sandbox-mail.provider.js';
import { OciEmailDeliveryProvider } from '../dist/mail-jobs/oci-email-delivery.provider.js';
import { syntheticSeedDatabaseUrls } from './synthetic-subscriptions-test-db.mjs';
import { applySyntheticMigrations } from './synthetic-migrations.mjs';

assert.equal(process.env.APP_ENV, 'test');
assert.equal(process.env.REAL_MAIL_SEND_ENABLED, 'false');
assert.equal(process.env.MAIL_PROVIDER, 'mock');
const { adminUrl, databaseName, databaseUrl } = syntheticSeedDatabaseUrls(process.env.DATABASE_URL);
process.env.DATABASE_URL = databaseUrl.href;
process.env.MAIL_JOB_PROCESSOR_ENABLED = 'false';
process.env.NODE_ENV = 'test';
for (const key of ['JWT_SECRET', 'REFRESH_TOKEN_SECRET', 'PLATFORM_JWT_SECRET',
  'PLATFORM_REFRESH_TOKEN_SECRET', 'PLATFORM_PROVISIONING_SECRET', 'AUTH_IDENTITY_HASH_SECRET']) {
  process.env[key] = randomBytes(32).toString('hex');
}
for (const key of ['TENANT_PURGE_PROCESSOR_ENABLED', 'RECORD_RETENTION_PROCESSOR_ENABLED', 'DELETION_PURGE_PROCESSOR_ENABLED']) {
  process.env[key] = 'false';
}
const calls = { bulk: 0, scan: 0, real: 0 };
const submitMock = MockBulkMailProvider.prototype.submit;
const sendMock = SandboxMailProvider.prototype.send;
function forbid(key) {
  return () => { calls[key]++; throw new Error('Unexpected provider invocation'); };
}
MockBulkMailProvider.prototype.submit = forbid('bulk');
SandboxMailProvider.prototype.send = forbid('scan');
OciEmailDeliveryProvider.prototype.send = forbid('real');

const models = ['bulkMailBatch', 'bulkMailGroup', 'bulkMailRecipient', 'bulkMailAttempt',
  'bulkMailConsent', 'bulkMailOptOut', 'bulkMailEligibilityFence'];
const code = bytes => randomBytes(bytes).toString('hex').toUpperCase();
const password = randomBytes(24).toString('hex');
const unsafeBulk = error => error.getStatus?.() === 409 && error.getResponse().code === 'TENANT_PURGE_BULK_MAIL_UNSAFE';
const baselineSchema = '20261130020000_mock_mail_quota';
const admin = new Client({ connectionString: adminUrl.href });
const sql = new Client({ connectionString: databaseUrl.href });
const db = new PrismaService();
const audit = new PlatformAuditService(db);
const platform = new PlatformTenantsService(db, audit);
const purge = new PlatformTenantPurgeService(db, audit);
const retention = new RecordRetentionService(db);
const scheduler = new RecordRetentionSchedulerService(db, retention, audit);
const bulk = new BulkMailService(db, new LocationAccessService(db, new AuditService(db)));
const legacyDist = process.env.BULK_RETENTION_BASELINE_DIST;
const reviewBaseline = process.argv.includes('--review-baseline');
if (reviewBaseline) assert(legacyDist, 'Set BULK_RETENTION_BASELINE_DIST to the compiled review baseline');
async function legacy(name, symbol) {
  const module = await import(pathToFileURL(path.resolve(legacyDist, 'platform', name + '.js')));
  return new module[symbol](db, audit);
}
async function counts(tenantId) {
  return Promise.all(models.map(model => db[model].count({ where: { tenantId } })));
}
async function fixture(confirmation = bulk, queuedAddresses = 0) {
  process.env.APP_ENV = 'test';
  const tenant = await db.tenant.create({ data: { name: 'Synthetic tenant', tenantCode: code(5), locationLimit: 1,
    subscription: { create: { plan: 'synthetic', status: 'trial', startAt: new Date(0), endAt: new Date('2099-01-01') } } } });
  const tenantId = tenant.id;
  const actor = await db.user.create({ data: { tenantId, role: 'tenant_manager', email: 'manager@example.invalid', passwordHash: 'synthetic' } });
  const user = { tenant_id: tenantId, user_id: actor.id, role: actor.role };
  const site = await db.location.create({ data: { tenantId, name: 'Synthetic site', locationCode: code(4) } });
  const personCode = code(6);
  const person = await db.personMapping.create({ data: { tenantId, locationId: site.id, personCode, scanCode: personCode,
    personName: 'Synthetic recipient', email: 'shared@example.invalid' } });
  await db.bulkMailConsent.create({ data: { tenantId, locationId: site.id, personId: person.id, email: person.email },
    select: { personId: true } });
  const people = [person.id];
  for (let i = 1; i < queuedAddresses; i++) {
    const nextCode = code(6);
    const next = await db.personMapping.create({ data: { tenantId, locationId: site.id, personCode: nextCode,
      scanCode: nextCode, personName: 'Synthetic second', email: 'second@example.invalid' } });
    await db.bulkMailConsent.create({ data: { tenantId, locationId: site.id, personId: next.id, email: next.email },
      select: { personId: true } });
    people.push(next.id);
  }
  const draft = { person_ids: people, subject: 'Synthetic notice', body: 'Synthetic message' };
  const preview = await confirmation.preview(user, draft);
  const batch = await confirmation.confirm(user, preview.preview_id);
  const group = await db.bulkMailGroup.findFirstOrThrow({ where: { tenantId, batchId: batch.id } });
  if (queuedAddresses) return { tenantId, code: tenant.tenantCode, person, group: group.id };
  await db.bulkMailGroup.update({ where: { id: group.id }, data: { status: 'accepted' } });
  const attempt = await db.bulkMailAttempt.create({ data: { tenantId, groupId: group.id, status: 'accepted',
    completedAt: new Date(), providerCallClosedAt: new Date(), targetCount: 1, acceptedCount: 1 }, select: { id: true } });
  await db.bulkMailOptOut.create({ data: { tenantId, email: '  SHARED@example.invalid\t' } });
  return { tenantId, code: tenant.tenantCode, batch: batch.id, group: group.id, attempt: attempt.id, draft, user };
}

async function run() {
  const version = Number((await sql.query('SHOW server_version_num')).rows[0].server_version_num);
  assert.equal(Math.floor(version / 10000), 16);
  // Build the fixtures with the application that understands that schema.
  const sourceSchema = reviewBaseline ? '20261130040000_bulk_mail_opt_out_address_key' : baselineSchema;
  await applySyntheticMigrations(sql, legacyDist ? { through: sourceSchema } : {});
  let confirmation = bulk;
  if (legacyDist) {
    const previous = await import(pathToFileURL(path.resolve(legacyDist, 'bulk-mail/bulk-mail.service.js')));
    confirmation = new previous.BulkMailService(db, new LocationAccessService(db, new AuditService(db)));
  }
  const target = await fixture(confirmation);
  const other = await fixture(confirmation);
  const full = [1, 1, 1, 1, 1, 1, 1];
  if (legacyDist) await applySyntheticMigrations(sql, { after: sourceSchema });
  await sql.query("CREATE TABLE synthetic_clock (at timestamptz NOT NULL)");
  await sql.query(`INSERT INTO synthetic_clock VALUES
    ((date_trunc('day', pg_catalog.clock_timestamp() AT TIME ZONE 'UTC') + interval '12 hours') AT TIME ZONE 'UTC')`);
  await sql.query("CREATE FUNCTION public.clock_timestamp() RETURNS timestamptz LANGUAGE sql VOLATILE AS 'SELECT at FROM public.synthetic_clock'");
  await sql.query("CREATE FUNCTION public.statement_timestamp() RETURNS timestamptz LANGUAGE sql STABLE AS 'SELECT at FROM public.synthetic_clock'");
  await sql.query('ALTER DATABASE "' + databaseName + '" SET search_path TO public, pg_catalog');
  await db.$disconnect();
  assert.deepEqual(await counts(target.tenantId), full);
  const account = await db.platformAdmin.create({ data: { email: 'platform@example.invalid', passwordHash: await argon2.hash(password) } });
  const session = await db.platformSession.create({ data: { platformAdminId: account.id, identityVersionSnapshot: account.identityVersion,
    refreshTokenHash: 'e'.repeat(64), expiresAt: new Date('2099-01-01') } });
  const actor = { platform_admin_id: account.id, session_id: session.id, identity_version: account.identityVersion };
  const remove = (service, tenant) => service.deleteTenant(actor, tenant.code, { password });
  process.env.APP_ENV = 'staging';
  process.env.STAGING_TENANT_DELETE_ENABLED = 'true';
  await assert.rejects(platform.deleteTenant(actor, target.code, { password: 'incorrect' }), /管理员密码错误/);
  if (legacyDist) {
    const previous = await legacy('platform-tenants.service', 'PlatformTenantsService');
    await assert.rejects(remove(previous, target), err => err.code === 'P2003' && /bulk_mail_batches_tenant_id_actor_id_fkey/.test(err.message));
    assert.deepEqual(await counts(target.tenantId), full);
    assert.equal((await db.tenant.findUniqueOrThrow({ where: { id: target.tenantId } })).status, 'staging_deleting');
    assert.equal((await db.subscription.findUniqueOrThrow({ where: { tenantId: target.tenantId } })).status, 'suspended');
    console.log('Pinned application + populated upgraded database: creator FK blocked Staging deletion and rolled back the family.');
  }
  await db.bulkMailGroup.update({ where: { id: target.group }, data: { status: 'processing' } });
  await assert.rejects(remove(platform, target), unsafeBulk);
  await db.bulkMailGroup.update({ where: { id: target.group }, data: { status: 'delivery_unknown' } });
  await db.bulkMailAttempt.update({ where: { id: target.attempt }, data: { status: 'delivery_unknown', providerCallClosedAt: null } });
  await assert.rejects(remove(platform, target), unsafeBulk);
  assert.deepEqual(await counts(target.tenantId), full);
  assert.deepEqual(await counts(other.tenantId), full);
  const { NestFactory } = await import('@nestjs/core');
  const { AppModule } = await import('../dist/app.module.js');
  const app = await NestFactory.create(AppModule, { logger: false });
  try {
    await app.init();
    const server = app.getHttpServer();
    const agent = request.agent(server);
    const route = '/api/platform/tenants/' + target.code + '/delete';
    await request(server).post(route).send({ password }).expect(401);
    await agent.post('/api/platform/auth/login').send({ email: account.email, password }).expect(201);
    const blocked = await agent.post(route).send({ password }).expect(409);
    assert.equal(blocked.body.code, 'TENANT_PURGE_BULK_MAIL_UNSAFE');
    await db.bulkMailAttempt.update({ where: { id: target.attempt }, data: { providerCallClosedAt: new Date() } });
    await sql.query("CREATE FUNCTION fail_bulk_test() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic rollback'; END $$");
    await sql.query('CREATE TRIGGER fail_staging BEFORE DELETE ON users FOR EACH ROW EXECUTE FUNCTION fail_bulk_test()');
    await assert.rejects(remove(platform, target), /synthetic rollback/);
    assert.deepEqual(await counts(target.tenantId), full);
    assert.deepEqual(await counts(other.tenantId), full);
    await sql.query('DROP TRIGGER fail_staging ON users');
    const deleted = await agent.post(route).send({ password }).expect(201);
    assert.equal(deleted.body.status, 'deleted');
    const replay = await agent.post(route).send({ password }).expect(201);
    assert.equal(replay.body.idempotency_replayed, true);
    assert.deepEqual(await counts(target.tenantId), full.map(() => 0));
    assert.deepEqual(await counts(other.tenantId), full);
    const receipt = await db.platformAuditLog.findFirstOrThrow({ where: { resourceId: target.tenantId, action: 'platform.tenant.staging_deleted' } });
    assert.equal(receipt.metadataJson.counts.bulk_attempts, 1);
    assert.equal(receipt.metadataJson.counts.bulk_opt_outs, 1);
    console.log('Staging HTTP deletion and replay: processing and unclosed unknown held; closed unknown retried, A removed, B preserved.');
    await quotaAfterDeletion(agent);
    await production(actor, other, full, agent);
  } finally {
    await app.close();
  }
  assert.deepEqual(calls, { bulk: 0, scan: 0, real: 0 });
  console.log('Provider calls during cleanup: bulk mock 0, scan mock 0, real 0.');
}

async function verifyLockedRecheck(a) {
  await sql.query('BEGIN');
  let pending;
  try {
    const lock = await sql.query('SELECT pg_backend_pid() AS pid FROM bulk_mail_batches WHERE id = $1 FOR UPDATE', [a.batch]);
    await sql.query("UPDATE bulk_mail_groups SET status = 'processing' WHERE id = $1", [a.group]);
    pending = retention.purgeBulkFamily(a.tenantId, a.batch);
    const until = Date.now() + 5000;
    let waiting = false;
    while (!waiting && Date.now() < until) {
      const [row] = await db.$queryRaw`SELECT EXISTS (SELECT FROM pg_stat_activity
        WHERE datname = current_database() AND ${lock.rows[0].pid}::int = ANY(pg_blocking_pids(pid))) AS waiting`;
      waiting = row.waiting;
      if (!waiting) await delay(10);
    }
    assert.equal(waiting, true, 'purger must acquire the worker batch lock');
    await sql.query('COMMIT');
  } finally {
    if (sql.getTransactionStatus() !== 'I') await sql.query('ROLLBACK');
    if (pending) assert.equal(await pending, 'blocked');
  }
}

async function quotaAfterDeletion(agent) {
  const setBudget = (requestsPerMinute, addressesPerMinute, addressesPerDay) =>
    db.mockMailQuota.update({ where: { id: 1 }, data: { requestsPerMinute, addressesPerMinute, addressesPerDay } });
  const next = () => db.$transaction(tx => checkMockMailQuota(tx, 1));
  const submitted = { scan: 0, bulk: 0 };
  const processor = new BulkMailProcessor(db, { submit(input) { submitted.bulk++; return submitMock(input); } });
  const scanAudit = new AuditService(db);
  const scans = new MailJobsService(db, new LicenseService(db), {
    send(input) { submitted.scan++; return sendMock(input); },
  }, scanAudit, new LocationAccessService(db, scanAudit), { kind: 'mock' });
  async function scanJob({ tenantId, person }) {
    const keys = { tenantId, locationId: person.locationId, personMappingId: person.id };
    const scan = await db.scanEvent.create({ data: { ...keys, scanCode: person.scanCode,
      scanType: 'entry', rawPayload: 'synthetic', receivedAt: new Date() } });
    return db.mailJob.create({ data: { ...keys, scanEventId: scan.id, toEmail: person.email,
      tenantNameSnapshot: 'Synthetic', locationNameSnapshot: 'Synthetic', personNameSnapshot: person.personName,
      personCodeSnapshot: person.personCode, subject: 'Synthetic', body: 'Synthetic', templateKey: 'synthetic',
      status: 'queued', scheduledAt: new Date(0), createdAt: new Date(0), cancelUntil: new Date(0), sendNotBefore: new Date(0) } });
  }
  await setBudget(2, 3, 8);
  const a = await fixture(bulk, 2);
  const first = await scanJob(a);
  await processor.processDueGroups(1);
  await scans.processQueuedMailJob(a.tenantId, first.id, null);
  assert.deepEqual(submitted, { scan: 1, bulk: 1 });
  assert.equal((await db.bulkMailAttempt.findFirstOrThrow({ where: { tenantId: a.tenantId } })).targetCount, 2);
  assert.equal((await next()).reason, 'mock_request_limit');
  const b = await fixture(bulk, 1);
  const second = await scanJob(b);
  const route = '/api/platform/tenants/' + a.code + '/delete';
  process.env.APP_ENV = 'staging';
  await sql.query('CREATE TRIGGER fail_quota BEFORE DELETE ON users FOR EACH ROW EXECUTE FUNCTION fail_bulk_test()');
  await agent.post(route).send({ password }).expect(500);
  assert.equal(await db.mockMailRetiredUsage.count(), 0);
  assert.equal((await next()).reason, 'mock_request_limit');
  await sql.query('DROP TRIGGER fail_quota ON users');
  await agent.post(route).send({ password }).expect(201);
  assert.equal((await agent.post(route).send({ password }).expect(201)).body.idempotency_replayed, true);
  const [usage] = await db.mockMailRetiredUsage.findMany();
  assert.deepEqual(Object.keys(usage).sort(), ['addresses', 'minuteUtc', 'requests']);
  assert.equal(usage.requests, 2n);
  assert.equal(usage.addresses, 3n);
  assert.equal((await next()).reason, 'mock_request_limit');
  await processor.processDueGroups(1);
  await scans.processQueuedMailJob(b.tenantId, second.id, null);
  assert.deepEqual(submitted, { scan: 1, bulk: 1 });
  await setBudget(8, 3, 8);
  assert.equal((await next()).reason, 'mock_address_limit');
  await sql.query("UPDATE synthetic_clock SET at = at + interval '1 minute'");
  await setBudget(8, 3, 3);
  assert.equal((await next()).reason, 'mock_daily_address_limit');
  await setBudget(8, 3, 4);
  // Exactly 3 addresses, even after rollback and replay. The fourth can go through.
  await processor.processDueGroups(1);
  assert.deepEqual(submitted, { scan: 1, bulk: 2 });
  assert.equal((await next()).reason, 'mock_daily_address_limit');
  await sql.query("UPDATE synthetic_clock SET at = at + interval '1 day'");
  await db.mailJob.update({ where: { id: second.id }, data: { scheduledAt: new Date(0) } });
  await scans.processQueuedMailJob(b.tenantId, second.id, null);
  assert.deepEqual(submitted, { scan: 2, bulk: 2 });
  assert.equal(await db.mockMailRetiredUsage.count(), 0);
  console.log('Staging quota: actual bulk (2 addresses) + scan (1) survived A deletion, rollback and replay. B released at UTC minute/day boundaries.');
}

async function production(actor, other, full, agent) {
  const a = await fixture();
  process.env.APP_ENV = 'production';
  await sql.query("UPDATE synthetic_clock SET at = '2025-02-28 11:59:59.999Z'");
  await sql.query("UPDATE bulk_mail_batches SET created_at = '2024-02-29 12:00:00' WHERE id = $1", [a.batch]);
  const clock = at => sql.query('UPDATE synthetic_clock SET at = $1', [at]);
  assert.equal(await retention.purgeBulkFamily(a.tenantId, a.batch), 'not_due');
  await sql.query("UPDATE bulk_mail_batches SET created_at = '2023-03-01 12:00:00' WHERE id = $1", [a.batch]);
  await clock('2024-02-29T12:00:00Z'); // 365 days, still one day short of the calendar year.
  assert.equal(await retention.purgeBulkFamily(a.tenantId, a.batch), 'not_due');
  await sql.query("UPDATE bulk_mail_batches SET created_at = '2024-02-29 12:00:00' WHERE id = $1", [a.batch]);
  await clock('2025-02-28T12:00:00.000Z');
  assert.equal(await retention.purgeBulkFamily(other.tenantId, a.batch), 'not_due');
  const due = async () => (await retention.dueBulkFamilies()).some(row => row.id === a.batch);
  assert.equal(await due(), true);
  await platform.deleteTenant(actor, a.code, { password });
  assert.equal(await due(), false);
  assert.equal(await retention.purgeBulkFamily(a.tenantId, a.batch), 'blocked');
  assert.deepEqual(await counts(a.tenantId), full);
  await platform.restoreTenant(actor, a.code);
  assert.equal(await due(), true);
  await verifyLockedRecheck(a);
  for (const [groupStatus, attemptStatus, called] of [
    ['partial', 'partial', true], ['suppressed', 'suppressed', true],
    ['failed', 'permanent_rejection', true], ['failed', 'temporary_rejection', true],
    ['stopped', 'not_submitted', false], ['canceled', 'deferred', false],
  ]) {
    await db.bulkMailGroup.update({ where: { id: a.group }, data: { status: groupStatus } });
    await db.bulkMailAttempt.update({ where: { id: a.attempt }, data: { status: attemptStatus,
      providerCallClosedAt: called ? new Date() : null } });
    assert.equal(await due(), true, groupStatus);
  }
  for (const status of ['queued', 'processing', 'unrecognized']) {
    await db.bulkMailGroup.update({ where: { id: a.group }, data: { status } });
    assert.equal(await due(), false);
    assert.equal(await retention.purgeBulkFamily(a.tenantId, a.batch), 'blocked');
  }
  await db.bulkMailGroup.update({ where: { id: a.group }, data: { status: 'delivery_unknown' } });
  assert.equal(await due(), false); // No matching unknown attempt.
  await db.bulkMailAttempt.update({ where: { id: a.attempt }, data: { status: 'delivery_unknown', providerCallClosedAt: null } });
  const waiting = await scheduler.runOnce();
  assert.equal(waiting.bulkFamilies, 0);
  assert.equal(waiting.unsafeBulkFamilies, 1);
  await db.bulkMailAttempt.update({ where: { id: a.attempt }, data: { providerCallClosedAt: new Date() } });
  const prior = await db.bulkMailAttempt.create({ data: { tenantId: a.tenantId, groupId: a.group,
    status: 'delivery_unknown', completedAt: new Date(), targetCount: 1 } });
  assert.equal(await due(), false); // A closed attempt never covers another open call.
  await db.bulkMailAttempt.update({ where: { id: prior.id }, data: { providerCallClosedAt: new Date() } });
  await sql.query('CREATE TRIGGER fail_bulk BEFORE DELETE ON bulk_mail_attempts FOR EACH ROW EXECUTE FUNCTION fail_bulk_test()');
  assert.equal((await scheduler.runOnce()).failed, 1);
  assert.deepEqual(await counts(a.tenantId), [1, 1, 1, 2, 1, 1, 1]);
  await sql.query('DROP TRIGGER fail_bulk ON bulk_mail_attempts');
  assert.equal((await scheduler.runOnce()).bulkFamilies, 1);
  const response = await agent.get('/api/platform/audit-logs')
    .query({ action: 'platform.record_retention.run', result: 'success' }).expect(200);
  const counters = response.body.items[0].metadata.counts;
  assert.equal(counters.bulk_families, 1);
  assert.equal(counters.scan_families, 0);
  assert.equal(counters.business_audits + counters.platform_audits, 0);
  assert.equal(counters.bulk_backlog + counters.unsafe_bulk_families, 0);
  assert(Object.keys(counters).every(key => /^[a-z][a-z0-9_]*$/.test(key)));
  assert.equal(await retention.purgeBulkFamily(a.tenantId, a.batch), 'not_due');
  assert.deepEqual(await counts(a.tenantId), [0, 0, 0, 0, 1, 1, 1]);
  assert.deepEqual(await counts(other.tenantId), full);
  const business = await db.auditLog.findFirstOrThrow({ where: { tenantId: a.tenantId, action: 'bulk_mail.confirm' } });
  assert.equal(await retention.purgeBusinessAudit(business.id, a.tenantId), 'not_due');
  await sql.query("UPDATE audit_logs SET created_at = '2024-02-29 12:00:00' WHERE id = $1", [business.id]);
  assert.equal((await scheduler.runOnce()).businessAudits, 1);
  process.env.APP_ENV = 'test';
  await assert.rejects(bulk.preview(a.user, a.draft), /重新核对/);
  console.log('Production daily: leap-day millisecond boundary, freeze, restore, unsafe metrics, rollback, replay, audit and opt-out passed.');

  process.env.APP_ENV = 'production';
  await sql.query("UPDATE bulk_mail_batches SET created_at = '2025-12-01' WHERE id = $1", [other.batch]);
  // One untouched queued group may retire only under the suspended whole-tenant gate.
  const queued = await db.bulkMailGroup.create({ data: { tenantId: other.tenantId, batchId: other.batch, position: 1 } });
  const sample = await db.bulkMailRecipient.findFirstOrThrow({ where: { tenantId: other.tenantId } });
  await db.bulkMailRecipient.create({ data: { tenantId: other.tenantId, batchId: other.batch, groupId: queued.id,
    personId: randomUUID(), personName: 'Synthetic second', locationId: sample.locationId,
    locationName: sample.locationName, email: 'second@example.invalid' } });
  await platform.deleteTenant(actor, other.code, { password });
  await clock('2026-02-28T12:00:00Z');
  if (legacyDist) {
    const previous = await legacy('platform-tenant-purge.service', 'PlatformTenantPurgeService');
    await assert.rejects(previous.purgeDueTenant(other.tenantId), /BULK_MAIL_REMAINS/);
    assert.deepEqual(await counts(other.tenantId), [1, 2, 2, 1, 1, 1, 1]);
  }
  await assert.rejects(platform.restoreTenant(actor, other.code), /恢复/);
  await db.bulkMailAttempt.update({ where: { id: other.attempt }, data: { completedAt: null } });
  await assert.rejects(purge.purgeDueTenant(other.tenantId), unsafeBulk);
  assert.deepEqual(await counts(other.tenantId), [1, 2, 2, 1, 1, 1, 1]);
  await db.bulkMailAttempt.update({ where: { id: other.attempt }, data: { completedAt: new Date() } });
  assert.equal((await purge.purgeDueTenant(other.tenantId)).outcome, 'purged');
  assert.deepEqual(await counts(other.tenantId), full.map(() => 0));
  assert.equal((await purge.purgeDueTenant(other.tenantId)).outcome, 'already_purged');
  await assert.rejects(db.bulkMailOptOut.create({ data: { tenantId: other.tenantId, email: 'shared@example.invalid' } }));
  assert.deepEqual(await counts(a.tenantId), [0, 0, 0, 0, 1, 1, 1]);
  console.log('Production terminal purge: young family and preferences removed, tombstone protected, replay passed.');
}

await admin.connect();
try {
  await admin.query('CREATE DATABASE "' + databaseName + '"');
  try {
    await sql.connect();
    await run();
  } finally {
    await db.$disconnect();
    await sql.end();
    await admin.query('DROP DATABASE "' + databaseName + '"');
  }
} finally {
  await admin.end();
}
