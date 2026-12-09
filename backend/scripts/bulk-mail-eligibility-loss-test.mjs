import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { Client } from 'pg';
import { syntheticSeedDatabaseUrls } from './synthetic-subscriptions-test-db.mjs';
import { PrismaService } from '../dist/prisma.service.js';
import { BulkMailService } from '../dist/bulk-mail/bulk-mail.service.js';
import { BulkMailProcessor } from '../dist/bulk-mail/bulk-mail-processor.service.js';
import { MockBulkMailProvider } from '../dist/bulk-mail/mock-bulk-mail.provider.js';
import { LocationAccessService } from '../dist/location-access/location-access.service.js';

assert.equal(process.env.APP_ENV, 'test');
assert.equal(process.env.MAIL_PROVIDER, 'mock');
assert.equal(process.env.REAL_MAIL_SEND_ENABLED, 'false');
const { adminUrl, databaseName, databaseUrl } = syntheticSeedDatabaseUrls(process.env.DATABASE_URL);
const code = bytes => randomBytes(bytes).toString('hex').toUpperCase();
const future = new Date('2099-01-01T00:00:00Z');

async function exercise(db, finishUpgrade) {
  const api = new BulkMailService(db, new LocationAccessService(db));
  const mock = new MockBulkMailProvider();
  let calls = 0;
  let reject = false;
  const worker = new BulkMailProcessor(db, { submit(input) {
    calls++;
    return reject ? { kind: 'rejected', code: '429', messageId: input.messageId, accepted: [], suppressed: [] } : mock.submit(input);
  } });
  async function fixture() {
    const t = await db.tenant.create({ data: { tenantCode: code(5), name: 'Synthetic', locationLimit: 2,
      subscription: { create: { status: 'trial', plan: 'mock', startAt: new Date(0), endAt: future } } } });
    const tenantId = t.id;
    const l = await db.location.create({ data: { tenantId, name: 'Test', locationCode: code(4) } });
    const u = await db.user.create({ data: { tenantId, role: 'operator', username: 'synthetic', passwordHash: 'synthetic' } });
    const assignment = { tenantId, locationId: l.id, operatorId: u.id };
    await db.operatorLocationAssignment.create({ data: assignment });
    const personCode = code(6);
    const p = await db.personMapping.create({ data: { tenantId, locationId: l.id, personName: 'Test',
      personCode, scanCode: personCode, email: 'shared@example.invalid' } });
    const consent = { tenantId, locationId: l.id, personId: p.id, email: p.email };
    await db.bulkMailConsent.create({ data: consent, select: { personId: true } });
    const user = { user_id: u.id, role: u.role, tenant_id: tenantId };
    async function confirm(actor = user) {
      const preview = await api.preview(actor, { person_ids: [p.id], subject: 'Notice', body: 'Synthetic content' });
      return (await api.confirm(actor, preview.preview_id)).id;
    }
    return { tenantId, l, u, p, consent, assignment, confirm };
  }
  const f = await fixture();
  const unrelated = await fixture();
  const { tenantId, l, u, p, consent, assignment } = f;
  // Reproduce an existing raw preference and an unsettled group from before
  // address keys were introduced. No temporary deletion of preferences.
  const oldBatch = await db.bulkMailBatch.create({ data: { tenantId, actorId: u.id, subject: 'Legacy', body: 'Synthetic' },
    select: { id: true } });
  const oldGroup = await db.bulkMailGroup.create({ data: { tenantId, batchId: oldBatch.id, position: 0 } });
  await db.bulkMailRecipient.create({ data: { tenantId, batchId: oldBatch.id, groupId: oldGroup.id,
    locationId: l.id, locationName: l.name, personId: p.id, personName: p.personName, email: p.email } });
  const oldPreference = { tenantId, email: '\t ' + p.email.toUpperCase() + ' \n' };
  await db.bulkMailOptOut.create({ data: oldPreference });
  const original = await db.bulkMailBatch.findUniqueOrThrow({ where: { id: oldBatch.id }, select: { eligibilityLossReason: true } });
  assert.equal(original.eligibilityLossReason, null);
  await finishUpgrade();
  assert.equal(await db.bulkMailOptOut.count({ where: oldPreference }), 1);
  await assert.rejects(f.confirm(), error => error.getStatus() === 409);
  await db.bulkMailOptOut.deleteMany({ where: oldPreference });
  await worker.processDueGroups();
  assert.equal(calls, 0);
  assert.equal((await db.bulkMailGroup.findUniqueOrThrow({ where: { id: oldGroup.id } })).status, 'stopped');
  const updateSub = data => db.subscription.update({ where: { tenantId }, data });
  const unusedTenant = await db.tenant.create({ data: { tenantCode: code(5), name: 'Scan-only tenant', locationLimit: 1,
    subscription: { create: { status: 'active', plan: 'test', startAt: new Date(0), endAt: future } } } });
  await db.subscription.update({ where: { tenantId: unusedTenant.id }, data: { status: 'suspended' } });
  assert.equal(await db.bulkMailEligibilityFence.count({ where: { tenantId: unusedTenant.id } }), 0);
  const updatePerson = data => db.personMapping.update({ where: { id: p.id }, data });
  const stateChanges = {
    assignment: async () => {
      await db.operatorLocationAssignment.deleteMany({ where: assignment });
      await db.operatorLocationAssignment.create({ data: assignment });
    },
    subscription: async () => { await updateSub({ status: 'suspended' }); await updateSub({ status: 'active' }); },
    elapsedSubscription: async () => {
      await db.$executeRaw`UPDATE subscriptions SET end_at = (clock_timestamp() AT TIME ZONE 'UTC') + interval '0.15 seconds'
        WHERE tenant_id = ${tenantId}::uuid`;
      await new Promise(resolve => setTimeout(resolve, 250));
      await updateSub({ endAt: future });
    },
    renewalCommitsAfterExpiry: async () => {
      await db.$executeRaw`UPDATE subscriptions SET end_at = (clock_timestamp() AT TIME ZONE 'UTC') + interval '0.8 seconds'
        WHERE tenant_id = ${tenantId}::uuid`;
      await db.$transaction(async tx => {
        const [clock] = await tx.$queryRaw`SELECT end_at > (clock_timestamp() AT TIME ZONE 'UTC') AS covered
          FROM subscriptions WHERE tenant_id = ${tenantId}::uuid`;
        assert(clock.covered, 'renewal began while old coverage was still valid');
        await tx.subscription.update({ where: { tenantId }, data: { endAt: future } });
        await new Promise(resolve => setTimeout(resolve, 850));
      });
    },
    tenant: async () => {
      for (const status of ['inactive', 'active']) await db.tenant.update({ where: { id: tenantId }, data: { status } });
    },
    actor: async () => {
      for (const mustChangePassword of [true, false]) await db.user.update({ where: { id: u.id }, data: { mustChangePassword } });
    },
    location: async () => {
      for (const status of ['inactive', 'active']) await db.location.update({ where: { id: l.id }, data: { status } });
    },
    person: async () => { await updatePerson({ status: 'inactive' }); await updatePerson({ status: 'active' }); },
    address: async () => {
      await updatePerson({ email: 'changed@example.invalid' });
      await updatePerson({ email: p.email });
      await db.bulkMailConsent.create({ data: consent });
    },
    consent: async () => {
      await db.bulkMailConsent.deleteMany({ where: consent });
      await db.bulkMailConsent.create({ data: consent });
    },
    consentChanged: async () => {
      for (const email of ['new@example.invalid', consent.email]) {
        await db.bulkMailConsent.updateMany({ where: { tenantId, personId: p.id }, data: { email } });
      }
    },
    optOut: async () => {
      const data = { tenantId, email: ' \t' + p.email.toUpperCase() + '\r\n ' };
      await db.bulkMailOptOut.create({ data });
      await assert.rejects(f.confirm(), error => error.getStatus() === 409);
      await db.bulkMailOptOut.deleteMany({ where: data });
    },
  };
  async function group(batchId) {
    return db.bulkMailGroup.findFirstOrThrow({ where: { batchId }, include: { attempts: { orderBy: { createdAt: 'asc' } } } });
  }
  for (const [reason, change] of Object.entries(stateChanges)) {
    const batchId = await f.confirm();
    await change(); // No worker sees the intermediate loss of eligibility.
    const before = calls;
    await worker.processDueGroups();
    const row = await group(batchId);
    assert.equal(calls, before, reason + ': a restored grant must never revive a confirmed batch');
    assert.equal(row.status, 'stopped', reason);
    assert.equal(row.attempts.at(-1).status, 'not_submitted', reason);
  }
  const retry = await f.confirm();
  reject = true;
  await worker.processDueGroups(1);
  reject = false;
  assert.equal((await group(retry)).retryCount, 1);
  await stateChanges.optOut();
  await db.bulkMailGroup.updateMany({ where: { batchId: retry }, data: { scheduledAt: new Date(0) } });
  const beforeRetry = calls;
  await worker.processDueGroups();
  assert.equal(calls, beforeRetry);
  assert.equal((await group(retry)).status, 'stopped');

  // A new confirmation, a manager who did not rely on the revoked assignment, and an unrelated tenant remain usable.
  const manager = await db.user.create({ data: { tenantId, role: 'tenant_manager', email: 'boss@example.invalid', passwordHash: 'synthetic' } });
  const managerBatch = await f.confirm({ user_id: manager.id, tenant_id: tenantId, role: manager.role });
  const outside = await unrelated.confirm();
  await stateChanges.assignment();
  const fresh = await f.confirm();
  const otherSite = await db.location.create({ data: { tenantId, locationCode: code(4), name: 'Other' } });
  const otherSiteAssignment = { tenantId, operatorId: u.id, locationId: otherSite.id };
  await db.operatorLocationAssignment.create({ data: otherSiteAssignment });
  await db.operatorLocationAssignment.deleteMany({ where: otherSiteAssignment });
  await updateSub({ endAt: new Date('2099-12-31T00:00:00Z') }); // Continuous coverage.
  await assert.rejects(db.$transaction(async tx => {
    await tx.operatorLocationAssignment.deleteMany({ where: assignment });
    throw new Error('rollback synthetic change');
  }), /rollback synthetic/);
  await worker.processDueGroups();
  for (const id of [managerBatch, outside, fresh]) assert.equal((await group(id)).status, 'accepted');

  // Hold a confirmed-but-uncommitted batch open; the revoker must see it
  // after the INSERT commits, even though its own DELETE started beforehand.
  const creator = new Client({ connectionString: databaseUrl.href });
  const revoker = new Client({ connectionString: databaseUrl.href });
  await Promise.all([creator.connect(), revoker.connect()]);
  const actor = { user_id: u.id, role: 'operator', tenant_id: tenantId };
  async function waitForBlock(holder) {
    for (let i = 0; i < 100; i++) {
      const [state] = await db.$queryRaw`SELECT EXISTS (SELECT 1 FROM pg_stat_activity
        WHERE ${holder}::int = ANY(pg_blocking_pids(pid))) AS blocked`;
      if (state.blocked) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('expected confirmation and revocation to block on the same tenant fence');
  }
  try {
    const id = randomUUID();
    const groupId = randomUUID();
    await creator.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    await creator.query("SET LOCAL TIME ZONE 'Pacific/Honolulu'");
    await creator.query('INSERT INTO bulk_mail_batches(id,tenant_id,actor_id,subject,body) VALUES($1,$2,$3,$4,$5)',
      [id, tenantId, u.id, 'Synthetic', 'Synthetic']);
    const creation = await creator.query(`SELECT abs(extract(epoch FROM created_at - (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'))) < 1 AS utc
      FROM bulk_mail_batches WHERE id = $1`, [id]);
    assert.equal(creation.rows[0].utc, true);
    await creator.query('INSERT INTO bulk_mail_groups(id,tenant_id,batch_id,position) VALUES($1,$2,$3,0)', [groupId, tenantId, id]);
    await creator.query(`INSERT INTO bulk_mail_recipients(tenant_id,batch_id,group_id,location_id,location_name,person_id,person_name,email)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [tenantId, id, groupId, l.id, l.name, p.id, p.personName, p.email]);
    const revoke = 'DELETE FROM operator_location_assignments WHERE tenant_id=$1 AND operator_id=$2 AND location_id=$3';
    const keys = [tenantId, u.id, l.id];
    const withdrawing = revoker.query(revoke, keys);
    await waitForBlock(creator.processID);
    await creator.query('COMMIT');
    await withdrawing;
    await db.operatorLocationAssignment.create({ data: assignment });
    await worker.processDueGroups();
    assert.equal((await group(id)).status, 'stopped');

    // Reverse the order. Confirmation sees the old valid selection initially,
    // waits for the revocation, retries on a fresh snapshot, and creates no batch.
    const { preview_id } = await api.preview(actor, { person_ids: [p.id], subject: 'Race', body: 'Synthetic' });
    const count = await db.bulkMailBatch.count();
    await revoker.query('BEGIN');
    await revoker.query(revoke, keys);
    const confirming = assert.rejects(api.confirm(actor, preview_id), error => error.getStatus() === 409);
    await waitForBlock(revoker.processID);
    await revoker.query('COMMIT');
    await confirming;
    assert.equal(await db.bulkMailBatch.count(), count);
  } finally {
    await Promise.all([creator.query('ROLLBACK'), revoker.query('ROLLBACK')]);
    await Promise.all([creator.end(), revoker.end()]);
  }
  assert.equal(await db.mailJob.count(), 0);
  assert.equal(await db.scanEvent.count(), 0);
  console.log(Object.keys(stateChanges).length + ' revoke/restore cases, late renewal commit, delayed retry, unrelated scope, continuous renewal, rollback, fresh confirmation, scan-only tenant, non-UTC session and both concurrent commit orders passed. Real provider calls: 0.');
}

const admin = new Client({ connectionString: adminUrl.href });
await admin.connect();
try {
  await admin.query('CREATE DATABASE "' + databaseName + '"');
  try {
    process.env.DATABASE_URL = databaseUrl.href;
    process.env.JWT_SECRET = randomUUID();
    const migrationRoot = new URL('../prisma/migrations/', import.meta.url);
    const migrations = (await readdir(migrationRoot, { withFileTypes: true })).filter(entry => entry.isDirectory())
      .map(entry => entry.name).sort();
    const upgrade = migrations.indexOf('20261130040000_bulk_mail_opt_out_address_key');
    assert(upgrade > 0);
    const connection = new Client({ connectionString: databaseUrl.href });
    await connection.connect();
    async function applyMigrations(names) {
      for (const name of names) {
        const sql = await readFile(new URL(name + '/migration.sql', migrationRoot), 'utf8');
        await connection.query(sql);
      }
    }
    const db = new PrismaService();
    try {
      await applyMigrations(migrations.slice(0, upgrade));
      await exercise(db, () => applyMigrations(migrations.slice(upgrade)));
    } finally { await db.$disconnect(); await connection.end(); }
  } finally { await admin.query('DROP DATABASE "' + databaseName + '"'); }
} finally { await admin.end(); }
