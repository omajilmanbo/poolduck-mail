import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { PrismaService } from '../dist/prisma.service.js';
import { applySyntheticMigrations } from './synthetic-migrations.mjs';
import { syntheticSeedDatabaseUrls } from './synthetic-subscriptions-test-db.mjs';

// Exercise the released account-scoped schema, then the actual global-mode
// migration. All markers, destinations and invocation evidence are synthetic.
export async function checkGlobalMailUpgrade(admin, source) {
  const { databaseName, databaseUrl } = syntheticSeedDatabaseUrls(source);
  await admin.query('CREATE DATABASE "' + databaseName + '"');
  const sql = new Client({ connectionString: databaseUrl.href });
  process.env.DATABASE_URL = databaseUrl.href;
  const db = new PrismaService();
  try {
    await sql.connect();
    const previous = '20261209010000_staging_bulk_oci';
    await applySyntheticMigrations(sql, { through: previous });
    const tenant = await db.tenant.create({ data: { tenantCode: 'AC00C00001', name: 'Synthetic upgrade', locationLimit: 1 } });
    const tenantId = tenant.id;
    const actor = await db.user.create({ data: { tenantId, role: 'tenant_manager', email: 'manager@example.invalid', passwordHash: 'synthetic' } });
    const site = await db.location.create({ data: { tenantId, name: 'Synthetic site', locationCode: 'AC00C001' } });
    const people = [];
    for (const n of [1, 2]) {
      const code = 'AC000000000' + n;
      const p = await db.personMapping.create({ data: { tenantId, locationId: site.id, personCode: code,
        scanCode: code, personName: 'Synthetic', email: 'p' + n + '@example.invalid' } });
      people.push(p);
      await db.bulkMailConsent.create({ data: { tenantId, locationId: site.id, personId: p.id, email: p.email } });
    }
    const key = 'a'.repeat(64);
    await sql.query('UPDATE bulk_mail_consents SET staging_grant_key = $1 WHERE person_id = $2', [key + ':' + randomUUID(), people[0].id]);
    await db.bulkMailOptOut.create({ data: { tenantId, email: '  OLD@example.invalid ' } });
    async function oldBatch(status) {
      const id = randomUUID();
      await sql.query(`INSERT INTO bulk_mail_batches (id, tenant_id, actor_id, subject, body, delivery_mode, route_key)
        VALUES ($1, $2, $3, 'Synthetic', 'Synthetic', 'oci', $4)`, [id, tenantId, actor.id, key]);
      const group = await db.bulkMailGroup.create({ data: { tenantId, batchId: id, position: 0, status,
        claimedAt: status === 'oci_queued' ? null : new Date(0) } });
      const target = await db.bulkMailRecipient.create({ data: { tenantId, batchId: id, groupId: group.id, personId: people[0].id,
        locationId: site.id, locationName: site.name, personName: people[0].personName, email: people[0].email }, select: { id: true } });
      if (status !== 'oci_queued') {
        const done = status === 'accepted';
        const attempt = randomUUID();
        await db.bulkMailAttempt.create({ data: { id: attempt, tenantId, groupId: group.id,
          targetCount: 1, providerInvokedAt: new Date(0), rfcMessageId: '<' + attempt + '@example.invalid>',
          status: done ? 'accepted' : 'invoked', acceptedCount: done ? 1 : 0, completedAt: done ? new Date(0) : null,
          providerCallClosedAt: done ? new Date(0) : null, results: { targets: { [target.id]: done ? 'accepted' : 'pending' } } } });
      }
      return id;
    }
    const pending = await oldBatch('oci_queued');
    const inFlight = await oldBatch('oci_processing');
    const accepted = await oldBatch('accepted');
    const evidence = await db.bulkMailAttempt.findMany({ orderBy: { id: 'asc' } });
    await applySyntheticMigrations(sql, { after: previous });
    assert.deepEqual(await db.bulkMailAttempt.findMany({ orderBy: { id: 'asc' } }), evidence);
    const scopes = (await sql.query('SELECT person_id,email,staging_grant_key FROM bulk_mail_consents WHERE tenant_id=$1', [tenantId])).rows;
    assert.equal(scopes.length, 2);
    for (const p of people) assert.deepEqual(scopes.find(r => r.person_id === p.id),
      { person_id: p.id, email: p.email, staging_grant_key: null });
    assert.equal((await db.bulkMailOptOut.findFirstOrThrow({ where: { tenantId } })).email, '  OLD@example.invalid ');
    for (const [id, status, stopped] of [[pending, 'stopped', true], [inFlight, 'oci_processing', true], [accepted, 'accepted', false]]) {
      const batch = await db.bulkMailBatch.findUniqueOrThrow({ where: { id }, include: { groups: true } });
      assert.equal(Boolean(batch.stoppedAt), stopped);
      assert.equal(batch.groups[0].status, status);
      assert.equal((await sql.query('SELECT bulk_mail_family_safe($1, $2, true) AS safe', [tenantId, id])).rows[0].safe, id !== inFlight);
    }
    // The previous application cannot recreate its removed grant/route, or
    // claim a newly confirmed global group using either previous queue predicate.
    await assert.rejects(sql.query('UPDATE bulk_mail_consents SET staging_grant_key=$1 WHERE person_id=$2',
      [key + ':' + randomUUID(), people[0].id]), { code: '23514' });
    await assert.rejects(() => oldBatch('oci_queued'), { code: '23514' });
    const fresh = await db.bulkMailBatch.create({ data: { tenantId, actorId: actor.id, subject: 'Synthetic', body: 'Synthetic', deliveryMode: 'oci' } });
    await db.bulkMailGroup.create({ data: { tenantId, batchId: fresh.id, position: 0, status: 'global_oci_queued' } });
    assert.equal((await sql.query(`SELECT id FROM bulk_mail_groups WHERE batch_id=$1
      AND status IN ('queued','processing','oci_queued','oci_processing')`, [fresh.id])).rowCount, 0);
    console.log('Global mode migration preserved ordinary consent, opt-outs and attempt evidence; old pending stopped, open calls protected, rollback claims and legacy writes isolated.');
  } finally {
    process.env.DATABASE_URL = source;
    try { await Promise.all([db.$disconnect(), sql.end()]); }
    finally { await admin.query('DROP DATABASE "' + databaseName + '"'); }
  }
}
