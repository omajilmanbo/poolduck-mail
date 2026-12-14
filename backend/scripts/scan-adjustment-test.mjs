import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import argon2 from 'argon2';
import { Client } from 'pg';
import request from 'supertest';
import { NestFactory } from '@nestjs/core';
import { syntheticSeedDatabaseUrls } from './synthetic-subscriptions-test-db.mjs';

assert(['test', 'local'].includes(process.env.APP_ENV));
const { adminUrl, databaseName, databaseUrl } = syntheticSeedDatabaseUrls(process.env.DATABASE_URL);
const admin = new Client({ connectionString: adminUrl.toString() });
await admin.connect();
try {
  await admin.query(`CREATE DATABASE "${databaseName}"`);
  try {
    Object.assign(process.env, {
      DATABASE_URL: databaseUrl.toString(), APP_ENV: 'test', NODE_ENV: 'test',
      MAIL_PROVIDER: 'mock', REAL_MAIL_SEND_ENABLED: 'false', MAIL_JOB_PROCESSOR_ENABLED: 'false',
      JWT_SECRET: 'synthetic-scan-adjustment-test-secret',
    });
    execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], { stdio: 'pipe' });
    const { AppModule } = await import('../dist/app.module.js');
    const { PrismaService } = await import('../dist/prisma.service.js');
    const { SandboxMailProvider } = await import('../dist/mail-jobs/sandbox-mail.provider.js');
    const { RecordRetentionService } = await import('../dist/retention/record-retention.service.js');
    const { RecordRetentionSchedulerService } = await import('../dist/retention/record-retention-scheduler.service.js');
    const app = await NestFactory.create(AppModule, { logger: false });
    try {
      await app.listen(0, '127.0.0.1');
      const sandbox = app.get(SandboxMailProvider);
      const mockSend = sandbox.send.bind(sandbox);
      let sends = 0;
      sandbox.send = (...args) => {
        sends += 1;
        return mockSend(...args);
      };
      const db = app.get(PrismaService);
      await verifyAdjustments(app.getHttpServer(), db,
        app.get(RecordRetentionService), app.get(RecordRetentionSchedulerService), databaseUrl);
      assert.equal(sends, 0);
      await verifyRollback(databaseUrl);
    } finally {
      await app.close();
    }
  } finally {
    await admin.query(`DROP DATABASE "${databaseName}"`);
  }
} finally {
  await admin.end();
}
console.log('ADR-027 scan adjustment HTTP/PostgreSQL checks passed.');

async function verifyAdjustments(server, db, retention, scheduler, databaseUrl) {
  const [version] = await db.$queryRaw`SELECT current_setting('server_version_num')::int AS version`;
  assert.equal(Math.floor(version.version / 10_000), 16);
  const now = Date.now();
  const password = randomUUID();
  const passwordHash = await argon2.hash(password);
  const tenant = await db.tenant.create({ data: {
    tenantCode: '10CA000182', name: 'Synthetic tenant', locationLimit: 2,
    subscription: { create: { plan: 'test', status: 'active',
      startAt: new Date(now - 86400000), endAt: new Date(now + 86400000) } },
    users: { create: [
      { role: 'tenant_manager', email: 'manager@example.invalid', passwordHash },
      { role: 'operator', username: 'scanner', passwordHash },
    ] },
  }, include: { users: true } });
  const managerRow = tenant.users.find(user => user.role === 'tenant_manager');
  const operatorRow = tenant.users.find(user => user.role === 'operator');
  const manager = request.agent(server);
  const operator = request.agent(server);
  await manager.post('/api/auth/login').send({
    tenant_code: tenant.tenantCode, identifier: 'manager@example.invalid', password,
  }).expect(201);
  await operator.post('/api/auth/login').send({
    tenant_code: tenant.tenantCode, identifier: 'scanner', password,
  }).expect(201);
  const location = await db.location.create({ data: {
    tenantId: tenant.id, name: 'Synthetic office', locationCode: '10CA0182',
    createdAt: new Date(now - 86400000),
  } });
  const person = await db.personMapping.create({ data: {
    tenantId: tenant.id, locationId: location.id, personCode: '01K0ABC00182',
    scanCode: '01K0ABC00182', personName: 'Synthetic person', email: 'scan@example.invalid',
    createdAt: new Date(now - 86400000),
  } });
  const assignment = await db.operatorLocationAssignment.create({ data: {
    tenantId: tenant.id, locationId: location.id, operatorId: operatorRow.id,
  } });
  const scans = '/api/scan-events';
  const missing = '/api/scan-adjustments/missing';
  const device = (await operator.post(scans).send({
    location_id: location.locationCode, scan_code: 'E' + person.personCode,
  }).expect(201)).body;
  const originalDevice = await db.scanEvent.findUniqueOrThrow({ where: { id: device.scan_event_id } });
  const originalMail = await db.mailJob.findUniqueOrThrow({ where: { id: device.mail_job_id } });
  const revise = `${scans}/${device.scan_event_id}/adjustments`;
  const key = randomUUID();
  const scope = { location_id: location.locationCode, person_code: person.personCode };
  const correction = { ...scope, expected_version: 0, action: 'exit', reason: 'Private synthetic correction' };
  const replace = (body = correction, idem = randomUUID()) => manager.post(revise).set('Idempotency-Key', idem).send(body);
  await db.personMapping.update({ where: { id: person.id }, data: { status: 'inactive' } });
  const changed = (await manager.post(revise).set('Idempotency-Key', key).send(correction).expect(201)).body;
  assert.equal(changed.kind, 'replace_action');
  assert.equal(changed.original_action, 'entry');
  assert.equal(changed.version, 1);
  await operator.post(revise).set('Idempotency-Key', key).send(correction).expect(403);
  const detail = (await manager.get(`${scans}/${device.scan_event_id}`).expect(200)).body;
  assert.equal(detail.action, 'entry');
  assert.equal(detail.effective_action, 'exit');
  assert.equal(detail.mail_job.action, 'entry');
  assert.equal(detail.adjustment.reason, correction.reason);
  assert.equal(detail.adjustment.actor_user_id, managerRow.id);
  assert.equal(detail.adjustment_version, 1);
  const visible = (await operator.get(`${scans}/${device.scan_event_id}`).expect(200)).body;
  assert.equal(visible.adjustment_kind, 'replace_action');
  assert.equal(visible.effective_action, 'exit');
  assert.equal(visible.adjustment, undefined);

  const manual = { ...scope, occurred_at: new Date(now - 1000).toISOString(), action: 'entry',
    reason: 'Private synthetic missing scan' };
  const insert = (actor, body = manual, idem = randomUUID()) =>
    actor.post(missing).set('Idempotency-Key', idem).send(body);
  await insert(manager).expect(409);
  await db.personMapping.update({ where: { id: person.id }, data: { status: 'active' } });
  const manualKey = randomUUID();
  const created = (await insert(manager, manual, manualKey).expect(201)).body;
  assert.equal(created.kind, 'insert_missing_action');
  assert.equal(created.scan_event_id, null);
  await insert(operator).expect(403);
  for (const conflicting of [insert(manager, manual, key), replace(correction, manualKey)]) {
    assert.equal((await conflicting.expect(409)).body.code, 'SCAN_ADJUSTMENT_IDEMPOTENCY_CONFLICT');
  }
  const manualDetail = `${missing}/${created.adjustment_id}`;
  const recorded = (await manager.get(manualDetail).expect(200)).body;
  assert.equal(recorded.reason, manual.reason);
  assert.equal(recorded.actor_user_id, managerRow.id);
  const operatorManual = (await operator.get(manualDetail).expect(200)).body;
  assert.equal(operatorManual.occurred_at, manual.occurred_at);
  assert.equal(operatorManual.reason, undefined);
  assert.equal(operatorManual.recorded_at, undefined);
  assert.equal(operatorManual.actor_user_id, undefined);
  const listed = (await operator.get(missing).query({
    location_id: location.locationCode, occurred_from: manual.occurred_at,
    occurred_before: new Date(now).toISOString(),
  }).expect(200)).body;
  assert.deepEqual(listed.items.map(row => row.adjustment_id), [created.adjustment_id]);
  const excluded = (await operator.get(missing).query({
    location_id: location.locationCode, occurred_before: manual.occurred_at,
  }).expect(200)).body;
  assert.equal(excluded.items.length, 0);

  const otherLocation = await db.location.create({ data: {
    tenantId: tenant.id, name: 'Second synthetic office', locationCode: '10CA0183',
    createdAt: new Date(now - 9 * 86_400_000),
  } });
  const otherPerson = await db.personMapping.create({ data: {
    tenantId: tenant.id, locationId: otherLocation.id, personCode: '01K0ABC00183',
    scanCode: '01K0ABC00183', personName: 'Second synthetic person', email: 'second@example.invalid',
    createdAt: new Date(now - 9 * 86_400_000),
  } });
  const otherScope = { location_id: otherLocation.locationCode, person_code: otherPerson.personCode };
  const foreign = await db.tenant.create({ data: {
    tenantCode: '10CA000183', name: 'Foreign synthetic tenant', locationLimit: 2,
    subscription: { create: { plan: 'test', status: 'active',
      startAt: new Date(now - 86400000), endAt: new Date(now + 86400000) } },
    users: { create: { role: 'tenant_manager', email: 'foreign@example.invalid', passwordHash } },
  } });
  const foreignManager = request.agent(server);
  await foreignManager.post('/api/auth/login').send({
    tenant_code: foreign.tenantCode, identifier: 'foreign@example.invalid', password,
  }).expect(201);
  await foreignManager.get(manualDetail).expect(404);
  await foreignManager.get(missing).query({ location_id: location.locationCode }).expect(404);
  await insert(foreignManager).expect(404);
  await foreignManager.post(revise).set('Idempotency-Key', key).send(correction).expect(404);
  await replace({ ...correction, person_code: otherPerson.personCode }).expect(404);
  await replace({ ...correction, location_id: otherLocation.locationCode, person_code: otherPerson.personCode }).expect(404);
  await operator.get(missing).query({ location_id: otherLocation.locationCode }).expect(404);
  await manager.post(missing).send(manual).expect(400);
  for (const overrides of [{ action: 'unknown' }, { reason: '   ' }, { tenant_id: tenant.id },
    { actor_user_id: operatorRow.id }, { occurred_at: manual.occurred_at.slice(0, -1) }]) {
    await insert(manager, { ...manual, ...overrides }).expect(400);
  }
  for (const timestamp of [now + 86_400_000, person.createdAt.getTime() - 1]) {
    const rejected = await insert(manager, { ...manual, occurred_at: new Date(timestamp).toISOString() }).expect(400);
    assert.equal(rejected.body.code, 'SCAN_ADJUSTMENT_TIME_OUT_OF_RANGE');
  }

  await db.subscription.update({ where: { tenantId: tenant.id }, data: { status: 'suspended' } });
  assert.deepEqual((await insert(manager, manual, manualKey).expect(200)).body, created);
  assert.deepEqual((await manager.post(revise).set('Idempotency-Key', key).send(correction).expect(200)).body, changed);
  await insert(manager).expect(403);
  await insert(manager, { ...manual, action: 'exit' }, manualKey).expect(409);
  const readOnly = (await operator.get(scans).query({ location_id: location.locationCode, action: 'exit' }).expect(200)).body;
  assert.deepEqual(readOnly.items.map(row => row.scan_event_id), [device.scan_event_id]);
  const csv = (await manager.get(`${scans}/export`).query({
    location_id: location.locationCode, created_from: new Date(now - 60_000).toISOString(),
    created_to: new Date(now + 60_000).toISOString(),
  }).expect(200)).text;
  assert.equal(csv.trim().split('\r\n').length, 2);
  assert.equal(csv.split('\r\n')[0],
    '\uFEFF"received_at","location","person_code","person_name","action","action_source","status","effective_status","canceled_at","mail_job_id","effective_action"');
  assert.ok(csv.trim().endsWith(',"exit"'));
  assert.ok(!csv.includes(manual.reason) && !csv.includes(correction.reason));
  assert.deepEqual(await db.scanEvent.findUniqueOrThrow({ where: { id: device.scan_event_id } }), originalDevice);
  assert.deepEqual(await db.mailJob.findUniqueOrThrow({ where: { id: device.mail_job_id } }), originalMail);

  // A pending tenant can read the original receipt if the manager's session remains authorized.
  await setPendingTenant(db, tenant.id);
  assert.deepEqual((await insert(manager, manual, manualKey).expect(200)).body, created);
  await insert(manager).expect(403);
  await restoreTenant(db, tenant.id);
  await db.subscription.update({ where: { tenantId: tenant.id }, data: { status: 'trial', endAt: new Date(now - 1) } });
  assert.deepEqual((await insert(manager, manual, manualKey).expect(200)).body, created);
  await insert(manager).expect(403);
  for (const status of ['active', 'trial']) {
    await db.subscription.update({ where: { tenantId: tenant.id },
      data: { status, startAt: new Date(now + 3_600_000), endAt: new Date(now + 86_400_000) } });
    await insert(manager).expect(403);
    await replace({ ...correction, expected_version: 1, action: 'entry' }).expect(403);
    assert.deepEqual((await insert(manager, manual, manualKey).expect(200)).body, created);
    assert.deepEqual((await replace(correction, key).expect(200)).body, changed);
  }
  await db.subscription.update({ where: { tenantId: tenant.id }, data: { startAt: new Date(now - 86_400_000) } });

  // Inactive resources can receive a new corrective version. Two requests compete for the same version.
  await db.location.update({ where: { id: location.id }, data: { status: 'inactive' } });
  await insert(manager).expect(409);
  const secondCorrection = { ...correction, expected_version: 1, action: 'entry' };
  const concurrentKeys = [randomUUID(), randomUUID()];
  const outcomes = await Promise.all(concurrentKeys.map(idem => replace(secondCorrection, idem)));
  assert.deepEqual(outcomes.map(outcome => outcome.status).sort(), [201, 409]);
  const winningIndex = outcomes.findIndex(outcome => outcome.status === 201);
  const winningReceipt = outcomes[winningIndex].body;
  assert.equal(winningReceipt.version, 2);
  assert.equal(outcomes.find(outcome => outcome.status === 409).body.code, 'SCAN_ADJUSTMENT_VERSION_CONFLICT');
  assert.deepEqual((await replace(secondCorrection, concurrentKeys[winningIndex]).expect(200)).body, winningReceipt);
  await db.location.update({ where: { id: location.id }, data: { status: 'active' } });

  // Fail the audit insert inside the transaction, then retry the same key under current gates.
  const failedKey = randomUUID();
  const secondManual = { ...manual, occurred_at: person.createdAt.toISOString() };
  await db.$executeRaw`CREATE FUNCTION reject_synthetic_adjustment_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.action = 'scan.adjustment.created' THEN RAISE EXCEPTION 'synthetic rollback'; END IF; RETURN NEW; END $$`;
  await db.$executeRaw`CREATE TRIGGER reject_synthetic_adjustment_audit BEFORE INSERT ON audit_logs
    FOR EACH ROW EXECUTE FUNCTION reject_synthetic_adjustment_audit()`;
  await insert(manager, secondManual, failedKey).expect(500);
  assert.equal(await db.scanAdjustment.count(), 3);
  assert.equal(await db.auditLog.count({ where: { action: 'scan.adjustment.created' } }), 3);
  await db.$executeRaw`DROP TRIGGER reject_synthetic_adjustment_audit ON audit_logs`;
  await db.$executeRaw`DROP FUNCTION reject_synthetic_adjustment_audit()`;
  await db.subscription.update({ where: { tenantId: tenant.id }, data: { status: 'suspended' } });
  await insert(manager, secondManual, failedKey).expect(403);
  await db.subscription.update({ where: { tenantId: tenant.id }, data: { status: 'trial' } });
  const retries = await Promise.all([insert(manager, secondManual, failedKey), insert(manager, secondManual, failedKey)]);
  assert.deepEqual(retries.map(response => response.status).sort(), [200, 201]);
  assert.deepEqual(retries[0].body, retries[1].body);
  const recovered = retries[0].body;
  const sameTimestamp = (await insert(manager, secondManual).expect(201)).body;
  const filter = { location_id: location.locationCode, limit: 1 };
  const firstPage = (await operator.get(missing).query(filter).expect(200)).body;
  const secondPage = (await operator.get(missing).query({ ...filter, cursor: firstPage.next_cursor }).expect(200)).body;
  const thirdPage = (await operator.get(missing).query({ ...filter, cursor: secondPage.next_cursor }).expect(200)).body;
  assert.equal(firstPage.items[0].adjustment_id, created.adjustment_id);
  assert.deepEqual(new Set([secondPage.items[0].adjustment_id, thirdPage.items[0].adjustment_id]),
    new Set([recovered.adjustment_id, sameTimestamp.adjustment_id]));
  assert.equal(thirdPage.next_cursor, null);
  await operator.get(missing).query({ ...filter, cursor: firstPage.next_cursor, occurred_from: manual.occurred_at }).expect(400);
  const operatorList = (await operator.get(scans).query({ location_id: location.locationCode }).expect(200)).body;
  assert.equal(operatorList.items.length, 1);
  assert.equal(operatorList.items[0].adjustment_kind, 'replace_action');
  assert.equal(operatorList.items[0].adjustment, undefined);
  assert.deepEqual(operatorList.items[0].same_action_warning, {
    previous_scan_event_id: null, previous_adjustment_id: created.adjustment_id, previous_received_at: manual.occurred_at,
  });

  const absentScope = { ...scope, person_code: '01K0ABC00000' };
  const absentCorrection = (await replace({ ...correction, ...absentScope }).expect(404)).body;
  const absentManual = (await insert(manager, { ...manual, ...absentScope }).expect(404)).body;
  for (const update of [
    data => db.location.update({ where: { id: location.id }, data }),
    data => db.personMapping.update({ where: { id: person.id }, data }),
  ]) {
    await update({ status: 'pending_delete', deletedAt: new Date(now),
      purgeAfter: new Date(now + 14 * 86_400_000), deletedFromStatus: 'active' });
    await replace({ ...correction, expected_version: 2 }).expect(409);
    await insert(manager).expect(409);
    await update({ status: 'purged', deletedFromStatus: null });
    assert.deepEqual((await replace({ ...correction, expected_version: 2 }).expect(404)).body, absentCorrection);
    assert.deepEqual((await insert(manager).expect(404)).body, absentManual);
    assert.deepEqual((await replace(correction, key).expect(200)).body, changed);
    assert.deepEqual((await insert(manager, manual, manualKey).expect(200)).body, created);
    await update({ status: 'active', deletedAt: null, purgeAfter: null, deletedFromStatus: null });
  }
  assert.equal(await db.scanAdjustment.count(), 5);
  assert.equal(await db.auditLog.count({ where: { action: 'scan.adjustment.created' } }), 5);
  assert.equal(await db.mailJob.count(), 1);
  assert.equal(await db.mailDeliveryAttempt.count(), 0);

  const [{ reference }] = await db.$queryRaw`SELECT clock_timestamp() AS reference`;
  const windowBoundary = reference.getTime() - 168 * 60 * 60 * 1000;
  const outside = { ...manual, ...otherScope, occurred_at: new Date(windowBoundary - 60_000).toISOString() };
  assert.equal((await insert(manager, outside).expect(400)).body.code, 'SCAN_ADJUSTMENT_TIME_OUT_OF_RANGE');
  const inside = { ...manual, ...otherScope, occurred_at: new Date(windowBoundary + 60_000).toISOString() };
  const backfilled = (await insert(manager, inside).expect(201)).body;
  assert.ok(Date.parse(backfilled.recorded_at) - Date.parse(backfilled.occurred_at) <= 168 * 60 * 60 * 1000);

  const sharedKey = randomUUID();
  const crossKind = await Promise.all([replace({ ...correction, expected_version: 2 }, sharedKey),
    insert(manager, inside, sharedKey)]);
  assert.deepEqual(crossKind.map(response => response.status).sort(), [201, 409]);
  assert.equal(crossKind.find(response => response.status === 409).body.code, 'SCAN_ADJUSTMENT_IDEMPOTENCY_CONFLICT');

  // Queue both HTTP requests behind the real person lock while the cancellation window is open.
  const cancelable = (await manager.post(scans).send({
    location_id: otherLocation.locationCode, scan_code: 'E' + otherPerson.personCode,
  }).expect(201)).body;
  const canceledPath = `${scans}/${cancelable.scan_event_id}`;
  const cancelKey = randomUUID();
  const cancelCorrection = { ...correction, ...otherScope };
  const [correctedFirst, thenCanceled] = await concurrentlyUnderPersonLock(databaseUrl,
    `${tenant.id}:${otherLocation.id}:${otherPerson.personCode}`,
    manager.post(`${canceledPath}/adjustments`).set('Idempotency-Key', cancelKey).send(cancelCorrection),
    manager.post(`${canceledPath}/cancel`));
  assert.equal(correctedFirst.status, 201);
  assert.equal(thenCanceled.status, 200);
  const beforeCancel = correctedFirst.body;
  const canceled = (await manager.get(canceledPath).expect(200)).body;
  assert.equal(canceled.action, 'entry');
  assert.equal(canceled.effective_action, null);
  assert.equal(canceled.effective_status, 'canceled');
  assert.equal(canceled.adjustment.adjustment_id, beforeCancel.adjustment_id);
  for (const action of ['entry', 'exit']) {
    const query = { location_id: otherLocation.locationCode, action };
    assert.deepEqual((await manager.get(scans).query(query).expect(200)).body.items, []);
    for (const path of [scans + '/export', '/api/mail-jobs/export']) {
      const result = await manager.get(path).query({ ...query,
        created_from: new Date(now - 60_000).toISOString(), created_to: new Date(now + 60_000).toISOString(),
      }).expect(200);
      assert.equal(result.text.split('\r\n').length, 1);
    }
  }
  const rejected = await manager.post(`${canceledPath}/adjustments`).set('Idempotency-Key', randomUUID())
    .send({ ...cancelCorrection, expected_version: 1, action: 'entry' }).expect(409);
  assert.equal(rejected.body.code, 'SCAN_ADJUSTMENT_TARGET_CANCELED');
  assert.deepEqual((await manager.post(`${canceledPath}/adjustments`).set('Idempotency-Key', cancelKey)
    .send(cancelCorrection).expect(200)).body, beforeCancel);

  const racePerson = await db.personMapping.create({ data: {
    tenantId: tenant.id, locationId: otherLocation.id, personCode: '01K0ABC00184',
    scanCode: '01K0ABC00184', personName: 'Synthetic race person', email: 'race@example.invalid',
  } });
  const raceScan = (await manager.post(scans).send({
    location_id: otherLocation.locationCode, scan_code: 'E' + racePerson.personCode,
  }).expect(201)).body;
  const racePath = `${scans}/${raceScan.scan_event_id}`;
  const [canceledFirst, thenRejected] = await concurrentlyUnderPersonLock(databaseUrl,
    `${tenant.id}:${otherLocation.id}:${racePerson.personCode}`,
    manager.post(`${racePath}/cancel`),
    manager.post(`${racePath}/adjustments`).set('Idempotency-Key', randomUUID())
      .send({ ...cancelCorrection, person_code: racePerson.personCode }));
  assert.equal(canceledFirst.status, 200);
  assert.equal(thenRejected.status, 409);
  assert.equal(thenRejected.body.code, 'SCAN_ADJUSTMENT_TARGET_CANCELED');
  const raceDetail = (await manager.get(racePath).expect(200)).body;
  assert.equal(raceDetail.effective_action, null);
  assert.equal(raceDetail.adjustment_version, 0);
  assert.equal(raceDetail.adjustment, null);

  await db.operatorLocationAssignment.delete({ where: { id: assignment.id } });
  await operator.get(manualDetail).expect(404);
  await operator.get(missing).query({ location_id: location.locationCode }).expect(404);
  assert.equal(await db.scanEvent.count(), 3);
  assert.equal(await db.mailJob.count(), 3);
  assert.equal(await db.mailDeliveryAttempt.count(), 0);
  assert.equal(await db.auditLog.count({ where: { action: 'scan.adjustment.created' } }), 8);
  const audits = await db.auditLog.findMany({ where: { action: 'scan.adjustment.created' }, select: { metadataJson: true } });
  assert.ok(audits.every(row => !JSON.stringify(row.metadataJson).includes('Private synthetic')));
  assert.deepEqual(await db.mailJob.findUniqueOrThrow({ where: { id: device.mail_job_id } }), originalMail);
  await verifyRetention(db, retention, scheduler, tenant.id, foreign.id, created.adjustment_id,
    [cancelable.scan_event_id, raceScan.scan_event_id]);
}

async function concurrentlyUnderPersonLock(databaseUrl, lockKey, ...httpRequests) {
  const client = new Client({ connectionString: databaseUrl.toString() });
  const responses = [];
  await client.connect();
  try {
    await client.query('SELECT pg_advisory_lock(hashtext($1))', [lockKey]);
    for (const httpRequest of httpRequests) {
      responses.push(httpRequest.then(response => response));
      let waiters = 0;
      for (let attempt = 0; attempt < 100 && waiters < responses.length; attempt += 1) {
        const { rows: [lock] } = await client.query(`
          SELECT count(*)::int AS waiters FROM pg_locks held JOIN pg_locks waiting
            USING (locktype, database, classid, objid, objsubid)
          WHERE held.pid = pg_backend_pid() AND held.locktype = 'advisory'
            AND held.granted AND NOT waiting.granted`);
        waiters = lock.waiters;
        if (waiters < responses.length) await delay(20);
      }
      assert.equal(waiters, responses.length);
    }
  } finally {
    await client.end();
  }
  return Promise.all(responses);
}

async function setPendingTenant(db, tenantId) {
  await db.$executeRaw`UPDATE tenants SET status = 'pending_delete',
    deleted_at = stamp.now, purge_after = stamp.now + interval '1 year',
    deleted_from_status = 'active', deleted_from_subscription_status = 'trial'
    FROM (SELECT statement_timestamp() AT TIME ZONE 'UTC' AS now) stamp
    WHERE id = ${tenantId}::uuid`;
}

async function restoreTenant(db, tenantId) {
  await db.$executeRaw`UPDATE tenants SET status = 'active', deleted_at = NULL, purge_after = NULL,
    deleted_from_status = NULL, deleted_from_subscription_status = NULL WHERE id = ${tenantId}::uuid`;
}

async function verifyRetention(db, retention, scheduler, tenantId, foreignId, missingId, canceledScanIds) {
  await assert.rejects(retention.dueMissingAdjustments(), /RETENTION_PRODUCTION_ONLY/);
  process.env.APP_ENV = 'production';
  try {
    await db.$executeRaw`UPDATE scan_adjustments
      SET recorded_at = stamp.now - interval '1 year' + interval '1 day',
          occurred_at = stamp.now - interval '1 year' - interval '1 day'
      FROM (SELECT statement_timestamp() AT TIME ZONE 'UTC' AS now) stamp WHERE id = ${missingId}::uuid`;
    assert.equal(await retention.purgeMissingAdjustment(tenantId, missingId), 'not_due');
    assert.equal(await retention.purgeMissingAdjustment(foreignId, missingId), 'not_due');
    await db.$executeRaw`UPDATE scan_adjustments SET recorded_at = occurred_at WHERE id = ${missingId}::uuid`;
    assert.ok((await retention.dueMissingAdjustments()).some(row => row.id === missingId));
    await setPendingTenant(db, tenantId);
    assert.equal(await retention.purgeMissingAdjustment(tenantId, missingId), 'blocked');
    assert.ok(!(await retention.dueMissingAdjustments()).some(row => row.id === missingId));
    await restoreTenant(db, tenantId);
    const run = await scheduler.runOnce();
    assert.equal(run.missingAdjustments, 1);
    assert.equal(run.missingAdjustmentBacklog, 0);
    assert.equal(await db.scanAdjustment.count({ where: { id: missingId } }), 0);
    for (const canceledScanId of canceledScanIds) {
      await db.scanEvent.update({ where: { id: canceledScanId }, data: { createdAt: new Date('2024-02-29T12:00:00Z') } });
      assert.equal(await retention.purgeScanFamily(tenantId, canceledScanId), 'deleted');
      assert.equal(await db.scanAdjustment.count({ where: { scanEventId: canceledScanId } }), 0);
    }
    assert.equal(await db.scanAdjustment.count({ where: { tenantId } }), 6);
  } finally {
    process.env.APP_ENV = 'test';
  }
}

async function verifyRollback(databaseUrl) {
  const client = new Client({ connectionString: databaseUrl.toString() });
  await client.connect();
  try {
    const rollback = await readFile(new URL('../prisma/rollback/20261207000000_scan_adjustments.sql', import.meta.url), 'utf8');
    await assert.rejects(client.query(rollback), /SCAN_ADJUSTMENT_ROLLBACK_HAS_RECORDS/);
    await client.query('ROLLBACK');
    assert.equal((await client.query('SELECT count(*)::int AS count FROM scan_adjustments')).rows[0].count, 6);
    await client.query('DELETE FROM scan_adjustments');
    const retained = () => client.query(`
      SELECT (SELECT jsonb_agg(s ORDER BY id) FROM scan_events s) AS scans,
             (SELECT jsonb_agg(m ORDER BY id) FROM mail_jobs m) AS jobs`);
    const before = (await retained()).rows[0];
    await client.query(rollback);
    assert.equal((await client.query("SELECT to_regclass('scan_adjustments') AS name")).rows[0].name, null);
    assert.equal((await client.query("SELECT to_regprocedure('require_scan_adjustment_cleanup()') AS name")).rows[0].name, null);
    assert.equal(before.scans.length, 1);
    assert.equal(before.jobs.length, 1);
    assert.deepEqual((await retained()).rows[0], before);
    const migration = await readFile(new URL('../prisma/migrations/20261207000000_scan_adjustments/migration.sql', import.meta.url), 'utf8');
    await client.query(migration);
    assert.equal((await client.query('SELECT count(*)::int AS count FROM scan_adjustments')).rows[0].count, 0);
    assert.ok((await client.query("SELECT to_regprocedure('require_scan_adjustment_cleanup()') AS name")).rows[0].name);
    assert.deepEqual((await retained()).rows[0], before);
  } finally {
    await client.end();
  }
}
