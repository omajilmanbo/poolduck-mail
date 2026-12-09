import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import { PrismaService } from '../dist/prisma.service.js';
import { runStagingBulkAccess } from './staging-bulk-access.mjs';
import { syntheticSeedDatabaseUrls } from './synthetic-subscriptions-test-db.mjs';

assert.equal(process.env.APP_ENV, 'test');
assert.equal(process.env.MAIL_PROVIDER, 'mock');
assert.equal(process.env.REAL_MAIL_SEND_ENABLED, 'false');
const { adminUrl, databaseName, databaseUrl } = syntheticSeedDatabaseUrls(process.env.DATABASE_URL);
const backend = fileURLToPath(new URL('..', import.meta.url));
const code = bytes => randomBytes(bytes).toString('hex').toUpperCase();

async function seed(db) {
  const tenantId = randomUUID(), locationId = randomUUID(), actorId = randomUUID();
  await db.tenant.create({ data: { id: tenantId, tenantCode: code(5), locationLimit: 2, name: 'Synthetic',
    subscription: { create: { plan: 'synthetic', status: 'trial', startAt: new Date(0), endAt: new Date('2099-01-01') } },
  } });
  await db.user.create({ data: { id: actorId, tenantId, username: 'synthetic', role: 'operator', passwordHash: 'unused' } });
  await db.location.create({ data: { id: locationId, tenantId, locationCode: code(4), name: 'Synthetic' } });
  await db.operatorLocationAssignment.create({ data: { tenantId, operatorId: actorId, locationId } });
  const recipients = [];
  for (let i = 0; i < 2; i++) {
    const personId = randomUUID(), email = 'Person' + randomUUID() + '@example.invalid', personCode = code(6);
    await db.personMapping.create({ data: { id: personId, tenantId, locationId, personCode, scanCode: personCode,
      personName: 'Synthetic', email } });
    recipients.push({ personId, email });
  }
  return { tenantId, actorId, locationId, recipients };
}

async function seedGroup(db, scope, deliveryMode, status) {
  // Offline database state only. No worker, client or provider is started.
  const { tenantId, actorId, locationId, recipients: [recipient] } = scope;
  const batch = await db.bulkMailBatch.create({ data: { tenantId, actorId, deliveryMode,
    routeKey: deliveryMode === 'oci' ? randomBytes(32).toString('hex') : null,
    subject: '[POOLDUCK TEST] Synthetic', body: 'Synthetic' } });
  const group = await db.bulkMailGroup.create({ data: { batchId: batch.id, tenantId, status, position: 0,
    claimedAt: status === 'oci_processing' ? new Date() : null } });
  await db.bulkMailRecipient.create({ data: { tenantId, batchId: batch.id, groupId: group.id, locationId,
    personId: recipient.personId, email: recipient.email, locationName: 'Synthetic', personName: 'Synthetic' } });
  return { group, batch };
}

async function exercise(db, pg, other) {
  const scope = await seed(db);
  const { tenantId, actorId, locationId, recipients } = scope;
  const second = await seed(db);
  const env = {
    APP_ENV: 'staging', MAIL_PROVIDER: 'mock', REAL_MAIL_SEND_ENABLED: 'false', CI: 'false',
    STAGING_BULK_OCI_ENABLED: 'false', STAGING_BULK_OCI_SCOPE: JSON.stringify(scope),
  };
  const run = (action, extra = {}, client = pg) => runStagingBulkAccess(client, action, { ...env, ...extra });
  const where = { tenantId };
  const consents = () => db.bulkMailConsent.findMany({ where, orderBy: { personId: 'asc' } });
  assert.deepEqual((await run('check')).matching_active_mappings, 2);
  assert.deepEqual(await consents(), []);
  await assert.rejects(run('grant', { STAGING_BULK_OCI_SCOPE: JSON.stringify({ ...scope, actorId: second.actorId }) }));
  await assert.rejects(run('grant', { APP_ENV: 'production' }));
  await assert.rejects(run('grant', { MAIL_PROVIDER: 'oci_email_delivery_https', REAL_MAIL_SEND_ENABLED: 'true' }));
  const changed = structuredClone(scope);
  changed.recipients[0].email = changed.recipients[0].email.toLowerCase();
  await assert.rejects(run('grant', { STAGING_BULK_OCI_SCOPE: JSON.stringify(changed) }));
  await db.bulkMailOptOut.create({ data: { tenantId, email: '  ' + recipients[1].email.toUpperCase() + ' ' } });
  await assert.rejects(run('grant'));
  assert.deepEqual(await consents(), []);
  await db.bulkMailOptOut.deleteMany({ where });
  const old = await db.bulkMailConsent.create({ data: { tenantId, locationId,
    personId: recipients[0].personId, email: recipients[0].email.toLowerCase() } });
  await assert.rejects(run('grant'));
  assert.equal((await run('revoke')).removed_consents, 0);
  assert.deepEqual(await consents(), [old]);
  await db.bulkMailConsent.deleteMany({ where });

  const grants = await Promise.all([run('grant'), run('grant', {}, other)]);
  assert(grants.every(g => g.paired && g.eligible && !g.ready));
  const first = await consents();
  assert.equal(first.length, 2);
  assert.equal(first[0].stagingGrantKey, first[1].stagingGrantKey);
  const secondEnv = { STAGING_BULK_OCI_SCOPE: JSON.stringify(second) };
  await run('grant', secondEnv);
  await db.bulkMailOptOut.create({ data: { tenantId: second.tenantId, email: recipients[0].email } });
  await run('grant');
  assert.deepEqual(await consents(), first);
  const summary = JSON.stringify(await run('check'));
  assert(![tenantId, actorId, locationId, ...recipients.flatMap(r => [r.personId, r.email]), first[0].stagingGrantKey]
    .some(secret => summary.includes(secret)));
  const enabled = { STAGING_BULK_OCI_ENABLED: 'true', STAGING_BULK_OCI_MAX_MESSAGE_BYTES: '1024',
    OCI_EMAIL_REGION: 'us-ashburn-1', OCI_EMAIL_SENDER_COMPARTMENT_ID: 'ocid1.compartment.oc1..synthetic',
    OCI_EMAIL_FROM_ADDRESS: randomUUID() + '@example.invalid', OCI_EMAIL_MESSAGE_ID_DOMAIN: 'example.invalid' };
  assert.equal((await run('check', enabled)).ready, true);
  const realScan = { ...enabled, MAIL_PROVIDER: 'oci_email_delivery_https', REAL_MAIL_SEND_ENABLED: 'true' };
  assert.equal((await run('grant', realScan)).ready, true);
  assert.equal((await run('check', realScan)).paired, true);
  assert.deepEqual(await consents(), first);
  assert.equal((await run('check', { ...enabled, MAIL_JOB_PROCESSOR_ENABLED: 'false' })).ready, false);
  assert.equal(await db.bulkMailBatch.count(), 0);
  const pending = await seedGroup(db, scope, 'oci', 'oci_queued');
  const claimed = await seedGroup(db, scope, 'oci', 'oci_processing');
  const unrelated = await seedGroup(db, second, 'mock', 'queued');
  const claimedAttempt = await db.bulkMailAttempt.create({ data: {
    tenantId, groupId: claimed.group.id, status: 'invoked', providerInvokedAt: new Date(), targetCount: 1,
  } });
  // A different actor's otherwise identical scope must not withdraw these consents.
  assert.equal((await run('revoke', { STAGING_BULK_OCI_SCOPE: JSON.stringify({ ...scope, actorId: second.actorId }) })).removed_consents, 0);
  await db.user.update({ where: { id: actorId }, data: { status: 'inactive' } });
  assert.equal((await run('check')).eligible, false);
  assert.deepEqual(await run('revoke'), { removed_consents: 2, stopped_groups: 1 });
  assert.equal((await db.bulkMailGroup.findUnique({ where: { id: pending.group.id } })).status, 'stopped');
  assert.equal((await db.bulkMailGroup.findUnique({ where: { id: claimed.group.id } })).status, 'oci_processing');
  assert((await db.bulkMailBatch.findUnique({ where: { id: claimed.batch.id } })).stoppedAt);
  assert.deepEqual(await db.bulkMailAttempt.findUnique({ where: { id: claimedAttempt.id } }), claimedAttempt);
  assert.equal((await db.bulkMailGroup.findUnique({ where: { id: unrelated.group.id } })).status, 'queued');
  assert.equal((await db.bulkMailBatch.findUnique({ where: { id: unrelated.batch.id } })).stoppedAt, null);
  assert.equal((await run('revoke')).removed_consents, 0);
  assert.equal((await run('check', secondEnv)).paired, true);
  assert.equal(await db.bulkMailOptOut.count({ where: { tenantId: second.tenantId } }), 1);
  await db.user.update({ where: { id: actorId }, data: { status: 'active' } });
  await run('grant');
  assert.notEqual((await consents())[0].stagingGrantKey, first[0].stagingGrantKey);
  assert.equal((await run('check')).pending_real_groups, 0);
  await db.personMapping.update({ where: { id: recipients[0].personId }, data: { email: randomUUID() + '@example.invalid' } });
  assert.equal((await run('revoke')).removed_consents, 1, 'surviving owned row can be revoked after an address change');
  assert.equal(await db.bulkMailBatch.count(), 3, 'only the three offline fixtures exist');
  assert.equal(await db.mailJob.count(), 0);
}

const admin = new Client({ connectionString: adminUrl.href });
await admin.connect();
try {
  const { rows: [version] } = await admin.query("SELECT current_setting('server_version_num')::int AS version");
  assert.equal(Math.floor(version.version / 10000), 16);
  await admin.query('CREATE DATABASE "' + databaseName + '"');
  try {
    process.env.DATABASE_URL = databaseUrl.href;
    execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], { cwd: backend, stdio: 'pipe' });
    const db = new PrismaService();
    const pg = new Client({ connectionString: databaseUrl.href }), other = new Client({ connectionString: databaseUrl.href });
    try {
      await Promise.all([pg.connect(), other.connect()]);
      await exercise(db, pg, other);
      console.log('PASS PG16: exact private mapping, no writes on check, concurrent grants, ownership, rotation, isolated withdrawals, zero submissions.');
    } finally {
      await Promise.all([db.$disconnect(), pg.end(), other.end()]);
    }
  } finally {
    await admin.query('DROP DATABASE "' + databaseName + '"');
  }
} finally {
  await admin.end();
}
