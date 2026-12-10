import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { applySyntheticMigrations } from './synthetic-migrations.mjs';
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

async function exercise(db, sql) {
  const api = new BulkMailService(db, new LocationAccessService(db));
  const mock = new MockBulkMailProvider();
  let calls = 0;
  let reject = false;
  const worker = new BulkMailProcessor(db, { submit(input) {
    calls++;
    return reject ? { kind: 'rejected', code: '429', messageId: input.messageId, accepted: [], suppressed: [] } : mock.submit(input);
  } });
  async function fixture(email = 'shared@example.invalid') {
    const t = await db.tenant.create({ data: { tenantCode: code(5), name: 'Synthetic', locationLimit: 2,
      subscription: { create: { status: 'trial', plan: 'mock', startAt: new Date(0), endAt: future } } } });
    const tenantId = t.id;
    const l = await db.location.create({ data: { tenantId, name: 'Test', locationCode: code(4) } });
    const u = await db.user.create({ data: { tenantId, role: 'operator', username: 'synthetic', passwordHash: 'synthetic' } });
    const assignment = { tenantId, locationId: l.id, operatorId: u.id };
    await db.operatorLocationAssignment.create({ data: assignment });
    const personCode = code(6);
    const p = await db.personMapping.create({ data: { tenantId, locationId: l.id, personName: 'Test',
      personCode, scanCode: personCode, email } });
    const consent = { tenantId, locationId: l.id, personId: p.id, email: p.email };
    const user = { user_id: u.id, role: u.role, tenant_id: tenantId };
    async function confirm(actor = user) {
      const preview = await api.preview(actor, { person_ids: [p.id], subject: 'Notice', body: 'Synthetic content' });
      return (await api.confirm(actor, preview.preview_id)).id;
    }
    return { tenantId, l, u, p, consent, assignment, confirm, user };
  }
  const f = await fixture();
  const unrelated = await fixture();
  const { tenantId, l, u, p, consent, assignment } = f;
  await db.bulkMailConsent.create({ data: consent, select: { personId: true } });
  // Reproduce an existing raw preference and an unsettled group from before
  // address keys were introduced. No temporary deletion of preferences.
  const oldBatch = await db.bulkMailBatch.create({ data: { tenantId, actorId: u.id, subject: 'Legacy', body: 'Synthetic' },
    select: { id: true } });
  const oldGroup = await db.bulkMailGroup.create({ data: { tenantId, batchId: oldBatch.id, position: 0 } });
  await db.bulkMailRecipient.create({ data: { tenantId, batchId: oldBatch.id, groupId: oldGroup.id,
    locationId: l.id, locationName: l.name, personId: p.id, personName: p.personName, email: p.email }, select: { id: true } });
  const oldPreference = { tenantId, email: '\t ' + p.email.toUpperCase() + ' \n' };
  await db.bulkMailOptOut.create({ data: oldPreference });
  const original = await db.bulkMailBatch.findUniqueOrThrow({ where: { id: oldBatch.id }, select: { eligibilityLossReason: true } });
  assert.equal(original.eligibilityLossReason, null);
  const priorPolicy = '20261210010000_global_mail_mode';
  await applySyntheticMigrations(sql, { after: '20261130030000_bulk_mail_tenant_status_trigger', through: priorPolicy });
  const matching = await fixture();
  await db.bulkMailConsent.create({ data: matching.consent });
  // Accepted, failed and still-open calls must keep their exact evidence. A
  // pre-upgrade queued confirmation keeps its old policy after the migration.
  const legacy = await db.bulkMailBatch.create({ data: { tenantId: matching.tenantId, actorId: matching.u.id, subject: 'Old policy', body: 'Synthetic' },
    select: { id: true } });
  const history = ['accepted', 'failed', 'global_oci_processing'];
  const historical = await db.bulkMailBatch.create({ data: { tenantId, actorId: u.id, deliveryMode: 'oci',
    subject: 'History', body: 'Synthetic' }, select: { id: true } });
  for (const [position, status] of history.entries()) {
    const g = await db.bulkMailGroup.create({ data: { tenantId, batchId: historical.id, position, status } });
    await db.bulkMailRecipient.create({ data: { tenantId, batchId: historical.id, groupId: g.id,
      locationId: l.id, locationName: l.name, personId: randomUUID(), personName: 'Archived', email: 'old' + position + '@example.invalid' },
      select: { id: true } });
    const open = status === 'global_oci_processing';
    await db.bulkMailAttempt.create({ data: { tenantId, groupId: g.id, targetCount: 1,
      status: open ? 'invoked' : status === 'failed' ? 'permanent_rejection' : 'accepted',
      acceptedCount: status === 'accepted' ? 1 : 0, providerInvokedAt: new Date(0),
      completedAt: open ? null : new Date(0), providerCallClosedAt: open ? null : new Date(0) } });
  }
  const priorGroups = await db.bulkMailGroup.findMany({ where: { batchId: historical.id },
    orderBy: { position: 'asc' }, include: { attempts: true } });
  const legacyGroup = await db.bulkMailGroup.create({ data: { tenantId: matching.tenantId, batchId: legacy.id, position: 0 } });
  await db.bulkMailRecipient.create({ data: { tenantId: matching.tenantId, batchId: legacy.id, groupId: legacyGroup.id,
    locationId: matching.l.id, locationName: matching.l.name, personId: matching.p.id, personName: matching.p.personName, email: matching.p.email },
    select: { id: true } });
  assert.equal(await db.bulkMailEligibilityFence.count({ where: { tenantId: unrelated.tenantId } }), 0);
  const tombstone = await db.tenant.create({ data: { tenantCode: code(5), name: 'Purged', locationLimit: 1,
    status: 'purged', deletedAt: new Date('2024-01-01Z'), purgeAfter: new Date('2025-01-01Z'),
    deletedFromStatus: 'active', deletedFromSubscriptionStatus: 'trial' } });
  // A provisioning transaction still committing while the migration installs
  // its INSERT trigger must be included in the subsequent backfill.
  const provisioner = new Client({ connectionString: databaseUrl.href });
  await provisioner.connect();
  let upgrade;
  const provisioned = randomUUID();
  try {
    await provisioner.query('BEGIN');
    await provisioner.query(`INSERT INTO tenants(id, tenant_code, name, location_limit, updated_at)
      VALUES ($1,$2,'Synthetic concurrent tenant',1,CURRENT_TIMESTAMP)`, [provisioned, code(5)]);
    upgrade = applySyntheticMigrations(sql, { after: priorPolicy });
    await waitForBlock(provisioner.processID);
    await provisioner.query('COMMIT');
  } finally {
    await provisioner.end();
    if (upgrade) await upgrade;
  }
  assert.equal(await db.bulkMailEligibilityFence.count({ where: { tenantId: provisioned } }), 1);
  assert.equal(await db.bulkMailEligibilityFence.count({ where: { tenantId: tombstone.id } }), 0);
  assert.equal(await db.bulkMailEligibilityFence.count({ where: { tenantId: unrelated.tenantId } }), 1);
  assert.equal(await db.bulkMailConsent.count({ where: { tenantId: unrelated.tenantId } }), 0);
  assert.equal(await db.bulkMailConsent.count({ where: consent }), 1);
  assert.equal((await db.bulkMailBatch.findUniqueOrThrow({ where: { id: oldBatch.id } })).eligibilityLossReason, 'address_opted_out');
  assert.deepEqual(await db.bulkMailGroup.findMany({ where: { batchId: historical.id },
    orderBy: { position: 'asc' }, include: { attempts: true } }), priorGroups);
  assert.equal((await db.bulkMailBatch.findUniqueOrThrow({ where: { id: legacy.id } })).requiresLegacyConsent, true);
  assert.equal(await db.bulkMailOptOut.count({ where: oldPreference }), 1);
  await assert.rejects(f.confirm(), error => error.getStatus() === 409);
  await db.bulkMailOptOut.deleteMany({ where: oldPreference });
  const current = await matching.confirm();
  assert.equal((await db.bulkMailBatch.findUniqueOrThrow({ where: { id: current } })).requiresLegacyConsent, false);
  await db.bulkMailConsent.updateMany({ where: matching.consent, data: { email: 'changed@example.invalid' } });
  await db.bulkMailConsent.deleteMany({ where: { tenantId: matching.tenantId, personId: matching.p.id } });
  assert.equal((await db.bulkMailBatch.findUniqueOrThrow({ where: { id: legacy.id } })).eligibilityLossReason, 'consent_revoked');
  assert.equal((await db.bulkMailBatch.findUniqueOrThrow({ where: { id: current } })).eligibilityLossReason, null);
  await worker.processDueGroups();
  assert.equal(calls, 1);
  assert.equal((await group(current)).status, 'accepted');
  assert.equal((await group(legacy.id)).status, 'stopped');
  assert.equal((await db.bulkMailGroup.findUniqueOrThrow({ where: { id: oldGroup.id } })).status, 'stopped');
  // JavaScript and the database collation may lowercase U+0130 differently.
  // The stored mock address and the tenant opt-out use the database key.
  const unicodeEmail = '\u0130nbox@example.invalid';
  const unicode = await fixture(unicodeEmail);
  const sameAddressElsewhere = await fixture(unicodeEmail);
  const secondCode = code(6);
  const second = await db.personMapping.create({ data: { tenantId: unicode.tenantId, locationId: unicode.l.id,
    personName: 'Another recipient', personCode: secondCode, scanCode: secondCode, email: 'other@example.invalid' } });
  const draft = { person_ids: [unicode.p.id, second.id], subject: 'Address keys', body: 'Synthetic' };
  const treePerson = async f => (await api.recipients(f.user)).locations.flatMap(l => l.people).find(p => p.id === f.p.id);
  assert.equal((await treePerson(unicode)).eligibility, 'eligible');
  const unicodeBatch = await unicode.confirm();
  const mixed = await api.preview(unicode.user, draft);
  const [{ address_key: canonical }] = await db.$queryRaw`SELECT bulk_mail_address_key(${unicodeEmail}) AS address_key`;
  const snapshot = await db.bulkMailRecipient.findFirstOrThrow({ where: { batchId: unicodeBatch } });
  const beforeUnicode = calls;
  await worker.processDueGroups();
  assert.deepEqual({ address: snapshot.email, status: (await group(unicodeBatch)).status, calls: calls - beforeUnicode },
    { address: canonical, status: 'accepted', calls: 1 });
  const pendingAlias = await unicode.confirm();
  const legacyPreference = { tenantId: unicode.tenantId, email: unicodeEmail.toLowerCase() };
  await db.bulkMailOptOut.create({ data: legacyPreference });
  assert.equal((await treePerson(unicode)).eligibility, 'opted_out');
  await db.bulkMailOptOut.deleteMany({ where: legacyPreference });
  await worker.processDueGroups();
  assert.equal(calls, beforeUnicode + 1);
  assert.equal((await group(pendingAlias)).status, 'stopped');
  assert.equal((await db.bulkMailBatch.findUniqueOrThrow({ where: { id: pendingAlias } })).eligibilityLossReason, 'address_opted_out');
  await db.bulkMailOptOut.create({ data: { tenantId: unicode.tenantId, email: ' \t' + unicodeEmail + '\r\n' } });
  assert.equal((await treePerson(unicode)).eligibility, 'opted_out');
  const beforeRejected = calls;
  const changed = error => error.getStatus() === 409 && error.getResponse().code === 'BULK_SELECTION_CHANGED';
  await assert.rejects(api.preview(unicode.user, draft), changed);
  await assert.rejects(api.confirm(unicode.user, mixed.preview_id), changed);
  assert.equal(await db.bulkMailBatch.count({ where: { tenantId: unicode.tenantId } }), 2);
  await worker.processDueGroups();
  assert.equal(calls, beforeRejected);
  assert.equal((await treePerson(sameAddressElsewhere)).eligibility, 'eligible');
  const isolated = await sameAddressElsewhere.confirm();
  await worker.processDueGroups();
  assert.equal((await group(isolated)).status, 'accepted');
  const updateSub = data => db.subscription.update({ where: { tenantId }, data });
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
  const outside = await (await fixture()).confirm();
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
    for (let i = 0; i < 250; i++) {
      const [waiter] = await db.$queryRaw`SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND ${holder}::int = ANY(pg_blocking_pids(pid))`;
      if (waiter) return waiter.pid;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('expected PostgreSQL transaction to wait for the other session');
  }
  try {
    // Existing tenant backfilled by the migration, first-ever confirmation.
    // Pause the real service on its final audit INSERT while it holds the
    // fence. An opt-out that starts now must see and latch the committed batch.
    assert.equal(await db.bulkMailBatch.count({ where: { tenantId: unrelated.tenantId } }), 0);
    await creator.query('BEGIN');
    await creator.query('LOCK TABLE audit_logs IN SHARE MODE');
    const firstConfirmation = unrelated.confirm();
    const confirmingPid = await waitForBlock(creator.processID);
    const preference = 'INSERT INTO bulk_mail_opt_outs(tenant_id,email) VALUES ($1,$2)';
    const optOut = revoker.query(preference, [unrelated.tenantId, unrelated.p.email]);
    await waitForBlock(confirmingPid);
    await creator.query('COMMIT');
    const [first] = await Promise.all([firstConfirmation, optOut]);
    await db.bulkMailOptOut.deleteMany({ where: { tenantId: unrelated.tenantId } });
    const before = calls;
    await worker.processDueGroups();
    assert.equal(calls, before);
    assert.equal((await group(first)).status, 'stopped');
    assert.equal((await db.bulkMailBatch.findUniqueOrThrow({ where: { id: first } })).eligibilityLossReason, 'address_opted_out');

    // A tenant created after upgrade also has a fence before any bulk or grant
    // exists. If the opt-out wins, Serializable retries and rejects the entire
    // confirmation. After the preference is removed, a fresh draft succeeds.
    const firstTimer = await fixture();
    assert.equal(await db.bulkMailConsent.count({ where: { tenantId: firstTimer.tenantId } }), 0);
    assert.equal(await db.bulkMailEligibilityFence.count({ where: { tenantId: firstTimer.tenantId } }), 1);
    const draft = await api.preview(firstTimer.user, { person_ids: [firstTimer.p.id], subject: 'Race', body: 'Synthetic' });
    await revoker.query('BEGIN');
    await revoker.query(preference, [firstTimer.tenantId, firstTimer.p.email.toUpperCase()]);
    const rejected = assert.rejects(api.confirm(firstTimer.user, draft.preview_id), error => error.getStatus() === 409);
    await waitForBlock(revoker.processID);
    await revoker.query('COMMIT');
    await rejected;
    assert.equal(await db.bulkMailBatch.count({ where: { tenantId: firstTimer.tenantId } }), 0);
    await db.bulkMailOptOut.deleteMany({ where: { tenantId: firstTimer.tenantId } });
    const freshFirst = await firstTimer.confirm();
    await worker.processDueGroups();
    assert.equal((await group(freshFirst)).status, 'accepted');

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
  console.log(Object.keys(stateChanges).length + ' revoke/restore cases, legacy policy and receipts, Unicode address keys and opt-outs, newly provisioned and backfilled tenant fences, first confirmations racing opt-outs in both commit orders, delayed retry, scope isolation, non-UTC session and assignment races passed. Real provider calls: 0.');
}

const admin = new Client({ connectionString: adminUrl.href });
await admin.connect();
try {
  await admin.query('CREATE DATABASE "' + databaseName + '"');
  try {
    process.env.DATABASE_URL = databaseUrl.href;
    process.env.JWT_SECRET = randomUUID();
    const connection = new Client({ connectionString: databaseUrl.href });
    await connection.connect();
    const db = new PrismaService();
    try {
      const version = Number((await connection.query('SHOW server_version_num')).rows[0].server_version_num);
      assert.equal(Math.floor(version / 10000), 16);
      await applySyntheticMigrations(connection, { through: '20261130030000_bulk_mail_tenant_status_trigger' });
      await exercise(db, connection);
    } finally { await db.$disconnect(); await connection.end(); }
  } finally { await admin.query('DROP DATABASE "' + databaseName + '"'); }
} finally { await admin.end(); }
