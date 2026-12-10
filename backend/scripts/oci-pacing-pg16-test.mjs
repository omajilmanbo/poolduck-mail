import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from 'pg';
import { PrismaService } from '../dist/prisma.service.js';
import { AuditService } from '../dist/audit/audit.service.js';
import { LicenseService } from '../dist/license/license.service.js';
import { LocationAccessService } from '../dist/location-access/location-access.service.js';
import { MailJobsService } from '../dist/mail-jobs/mail-jobs.service.js';
import { OciEmailDeliveryProvider, guardedScanClient } from '../dist/mail-jobs/oci-email-delivery.provider.js';
import { OciMailRateLimiter } from '../dist/mail-jobs/oci-mail-rate-limiter.js';
import { ScanEventsService } from '../dist/scan-events/scan-events.service.js';
import { localPostgresUrl } from './synthetic-subscriptions-test-db.mjs';

assert(['local', 'test'].includes(process.env.APP_ENV), 'Local/test only');
const url = localPostgresUrl(process.env.DATABASE_URL);
process.env.MAIL_PROVIDER = 'mock';
process.env.REAL_MAIL_SEND_ENABLED = 'false';
url.pathname = '/postgres';
const admin = new Client({ connectionString: url.href });
const database = 'poolduck_pacing_' + randomUUID().replaceAll('-', '');
const calls = new Map();
const fake = {
  async send({ mailJobId, attemptId }) {
    const attempts = calls.get(mailJobId) ?? [];
    attempts.push(attemptId);
    calls.set(mailJobId, attempts);
    return {
      provider: 'oci_email_delivery_https', success: true, disposition: 'accepted',
      providerMessageId: attemptId, envelopeId: attemptId, opcRequestId: attemptId,
    };
  },
};

const oci = { kind: 'oci_email_delivery_https', messageIdDomain: 'example.invalid' };
function worker(db, provider = fake, config = oci, license = new LicenseService(db)) {
  const audit = new AuditService(db);
  return new MailJobsService(db, license, provider, audit,
    new LocationAccessService(db, audit), config,
    new OciMailRateLimiter(db));
}

async function fixture(db, suffix) {
  const tenant = await db.tenant.create({ data: {
    tenantCode: '10CA00000' + suffix, name: 'Synthetic tenant', locationLimit: 1,
    subscription: { create: { plan: 'test', status: 'active', startAt: new Date(0), endAt: new Date('2099-01-01') } },
  } });
  const location = await db.location.create({ data: {
    tenantId: tenant.id, locationCode: '10CA100' + suffix, name: 'Synthetic location',
  } });
  const person = await db.personMapping.create({ data: {
    tenantId: tenant.id, locationId: location.id, personCode: '01K0ABC1000' + suffix,
    scanCode: '01K0ABC1000' + suffix, personName: 'Synthetic person', email: 'fixture@example.invalid',
  } });
  return { tenant, location, person };
}

async function dueJob(db, { tenant, location, person }, deliveryMode = 'oci') {
  const keys = { tenantId: tenant.id, locationId: location.id, personMappingId: person.id };
  const [{ receivedAt }] = await db.$queryRaw`SELECT (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - INTERVAL '1 minute' AS "receivedAt"`;
  const deadline = new Date(receivedAt.getTime() + 10_000);
  const scan = await db.scanEvent.create({ data: {
    ...keys, scanCode: person.scanCode, scanType: 'entry', action: 'entry',
    actionSource: 'person_action_code', rawPayload: 'synthetic', receivedAt, createdAt: receivedAt,
  } });
  // Model an already-due retry. Nonzero lets us detect both increment and reset on deferral.
  return db.mailJob.create({ data: {
    ...keys, scanEventId: scan.id, tenantNameSnapshot: tenant.name, locationNameSnapshot: location.name,
    personNameSnapshot: person.personName, personCodeSnapshot: person.personCode, actionSnapshot: 'entry',
    toEmail: person.email, subject: 'Synthetic', body: 'Synthetic', templateKey: 'synthetic',
    deliveryMode, status: 'queued', retryCount: 1, scheduledAt: new Date(deadline.getTime() + 30_000),
    createdAt: receivedAt, cancelUntil: deadline, sendNotBefore: deadline,
  } });
}

function processJob(service, job) {
  return service.processQueuedMailJob(job.tenantId, job.id, null);
}

const readJob = (db, id) => db.mailJob.findUniqueOrThrow({ where: { id }, include: { deliveryAttempts: true } });

function acceptedAttempt(job) {
  assert.equal(job.status, 'sent');
  assert.equal(job.retryCount, 1);
  assert.equal(job.scheduledAt, null);
  const invoked = job.deliveryAttempts.filter(attempt => attempt.providerInvokedAt);
  assert.equal(invoked.length, 1);
  assert.equal(invoked[0].status, 'succeeded');
  assert.equal(invoked[0].tenantId, job.tenantId);
  assert.ok(invoked[0].rfcMessageId);
  assert.deepEqual(calls.get(job.id), [invoked[0].id]);
  return invoked[0];
}

async function checkDeferred(db, response, prior) {
  const job = await readJob(db, response.mail_job_id);
  if (job.status === 'sent') {
    const actual = acceptedAttempt(job);
    const gap = Math.abs(actual.providerInvokedAt - prior.providerInvokedAt);
    assert.ok(gap >= 50, `Two reservations were admitted only ${gap} ms apart`);
    throw new Error(`Inconclusive: the workers reached the database ${gap} ms apart; the 50 ms deferral window was not sampled`);
  }
  assert.equal(job.status, 'queued');
  assert.equal(response.status, 'queued');
  assert.equal(job.retryCount, 1);
  assert.equal(response.retry_count, job.retryCount);
  assert.equal(job.errorMessage, 'PROVIDER_RATE_LIMITED');
  assert.equal(response.provider_result.error_message, job.errorMessage);
  assert.equal(job.claimedAt, null);
  assert.equal(job.claimAttemptId, null);
  assert.equal(job.scheduledAt.getTime(), prior.providerInvokedAt.getTime() + 50);
  assert.equal(response.scheduled_at, job.scheduledAt.toISOString());
  assert.equal(job.deliveryAttempts.length, 1);
  const [attempt] = job.deliveryAttempts;
  assert.equal(attempt.tenantId, job.tenantId);
  assert.equal(attempt.status, 'deferred');
  assert.equal(attempt.errorCode, job.errorMessage);
  assert.ok(attempt.completedAt && attempt.completedAt < job.scheduledAt);
  assert.equal(attempt.providerInvokedAt, null);
  assert.equal(attempt.rfcMessageId, null);
  assert.equal(attempt.providerMessageId, null);
  assert.deepEqual(calls.get(job.id) ?? [], []);
  assert.equal(await db.auditLog.count({ where: {
    tenantId: job.tenantId, resourceId: job.id, action: 'mail.rate.deferred',
  } }), 1);
  return job;
}

async function exercise() {
  const first = new PrismaService();
  const second = new PrismaService();
  const reopened = new PrismaService();
  try {
    const pid = async db => (await db.$queryRaw`SELECT pg_backend_pid() AS pid`)[0].pid;
    const oldPids = await Promise.all([pid(first), pid(second)]);
    assert.notEqual(oldPids[0], oldPids[1]);
    const refs = await Promise.all([fixture(first, '1'), fixture(second, '2')]);
    const jobs = await Promise.all(refs.map(ref => dueJob(first, ref)));
    const workers = [worker(first), worker(second)];
    const results = await Promise.all(jobs.map((job, i) => processJob(workers[i], job)));
    const winner = results.findIndex(result => result.status === 'sent');
    assert.notEqual(winner, -1);
    const winningJob = await readJob(first, jobs[winner].id);
    assert.equal(winningJob.deliveryAttempts.length, 1);
    const admitted = acceptedAttempt(winningJob);
    const deferred = await checkDeferred(second, results[1 - winner], admitted);
    assert.equal(calls.size, 1);
    console.log('Two workers: 1 succeeded, 1 deferred; scheduledAt = reservation + 50 ms; retryCount = 1; fake calls 1 / 0.');

    const next = await dueJob(first, refs[winner]);
    await Promise.all([first.$disconnect(), second.$disconnect()]);
    const newPid = await pid(reopened);
    assert.ok(!oldPids.includes(newPid));
    const writer = worker(reopened);
    // PostgreSQL decides when the persisted job is due, including after a cold reconnect.
    await reopened.$queryRaw`SELECT 1::int FROM pg_sleep(GREATEST(0,
      EXTRACT(EPOCH FROM (${deferred.scheduledAt}::timestamp - clock_timestamp() AT TIME ZONE 'UTC'))))`;
    // Warm only the independent connection. The next service and limiter are constructed
    // after the previous worker has committed its reservation and disconnected.
    const readerPid = await pid(second);
    assert.ok(![...oldPids, newPid].includes(readerPid));
    const retried = await processJob(writer, deferred);
    await reopened.$disconnect();
    const afterRestart = await processJob(worker(second), next);
    assert.equal(retried.status, 'sent');
    const resumed = await readJob(second, deferred.id);
    const latest = acceptedAttempt(resumed);
    assert.ok(latest.providerInvokedAt >= deferred.scheduledAt);
    assert.equal(resumed.deliveryAttempts.length, 2);
    const oldAttempt = resumed.deliveryAttempts.find(a => a.id === deferred.deliveryAttempts[0].id);
    assert.deepEqual(oldAttempt, deferred.deliveryAttempts[0]);
    await checkDeferred(second, afterRestart, latest);
    assert.equal(calls.size, 2);
    console.log('Reconnected: 1 preserved deferred row, 1 due re-claim succeeded; newly initialized service deferred the third job; total fake calls 2.');
  } finally {
    await Promise.all([first.$disconnect(), second.$disconnect(), reopened.$disconnect()]);
  }
}

// Run both original #151 actions through the normal scan and first-claim paths.
async function checkScanTransport(db, fixtures) {
  const config = { ...oci, region: 'ap-tokyo-1', senderCompartmentId: 'ocid1.compartment.oc1..synthetic',
    fromAddress: 'sender@example.invalid' };
  const wire = [];
  const provider = new OciEmailDeliveryProvider(config, guardedScanClient(config, { async send(request) {
    const details = JSON.parse(request.body);
    wire.push(details);
    return Response.json({ messageId: details.messageId, envelopeId: randomUUID(), suppressedRecipients: [] },
      { headers: { 'opc-request-id': randomUUID() } });
  } }));
  const audit = new AuditService(db);
  const scanner = new ScanEventsService(db, new LicenseService(db), audit, new LocationAccessService(db, audit), config);
  const sender = worker(db, provider, config);
  const jobs = [];
  for (const [ref, action, label] of [[fixtures[0], 'E', '入室'], [fixtures[1], 'X', '退室']]) {
    const tenantId = ref.tenant.id;
    const account = await db.user.findFirstOrThrow({ where: { tenantId, username: 'synthetic' } });
    const result = await scanner.createScanEvent({ tenant_id: tenantId, user_id: account.id, role: 'operator' },
      { location_id: ref.location.locationCode, scan_code: action + ref.person.personCode }, randomUUID());
    const job = await readJob(db, result.mail_job_id);
    assert.equal(job.subject, `【${ref.tenant.name}】【${ref.location.name}】からのお知らせ-${label}`);
    assert.equal(job.toEmail, ref.person.email);
    assert.equal(job.deliveryAttempts.length, 0);
    jobs.push(job);
  }
  const old = await dueJob(db, fixtures[0]);
  await db.mailJob.update({ where: { id: old.id }, data: { status: 'failed',
    scheduledAt: null, errorMessage: 'STAGING_MAIL_EGRESS_DENIED' } });
  const before = await readJob(db, old.id);
  await assert.rejects(processJob(sender, old), { status: 409 });
  await delay(10_050); // Let the normal cancellation window expire.
  for (const job of jobs) {
    assert.equal((await processJob(sender, job)).status, 'sent');
    const actual = wire.at(-1);
    assert.deepEqual(actual.recipients, { to: [{ email: job.toEmail }] });
    assert.equal(actual.subject, job.subject);
    assert.equal(actual.bodyText, job.body);
    assert.equal((await readJob(db, job.id)).deliveryAttempts.length, 1);
    await delay(60); // Shared OCI pacing between two independent first attempts.
  }
  assert.equal(wire.length, 2);
  assert.deepEqual(await readJob(db, old.id), before);
  console.log('Both #151 actions reached only the in-memory HTTP transport with the exact business snapshot; historical failure stayed terminal.');
}

async function checkModePinning(db) {
  const [session] = await db.$queryRaw`SELECT current_setting('TimeZone') AS zone`;
  assert.equal(session.zone, 'Asia/Tokyo');
  const first = await fixture(db, '1');
  const other = await fixture(db, '2');
  const mockConfig = { kind: 'mock' };
  const sentByMock = [];
  const mock = worker(db, { send: async ({ mailJobId }) => {
    sentByMock.push(mailJobId);
    return { success: true, provider: 'sandbox' };
  } }, mockConfig);
  const real = worker(db);
  const audit = new AuditService(db);
  const locations = new LocationAccessService(db, audit);
  for (const [refs, config, mode] of [[first, mockConfig, 'mock'], [other, oci, 'oci']]) {
    const { tenant, location, person } = refs;
    const account = await db.user.create({ data: {
      tenantId: tenant.id, username: 'synthetic', passwordHash: 'synthetic', role: 'operator',
    } });
    await db.operatorLocationAssignment.create({ data: { tenantId: tenant.id, locationId: location.id, operatorId: account.id } });
    const actor = { tenant_id: tenant.id, user_id: account.id, role: 'operator' };
    const scanner = new ScanEventsService(db, new LicenseService(db), audit, locations, config);
    const input = { location_id: location.locationCode, scan_code: 'E' + person.personCode };
    const result = await scanner.createScanEvent(actor, input, 'synthetic-mode-check');
    const stored = await readJob(db, result.mail_job_id);
    assert.equal(stored.deliveryMode, mode);
    assert.equal(stored.subject, '【Synthetic tenant】【Synthetic location】からのお知らせ-入室');
    assert.equal(stored.status, 'waiting');
    assert.equal(stored.sendNotBefore.getTime() - Date.parse(result.server_time), 10_000);
    assert.deepEqual(stored.cancelUntil, stored.sendNotBefore);
    await assert.rejects(processJob(mode === 'mock' ? mock : real, stored), { status: 409 });
    const switched = new ScanEventsService(db, new LicenseService(db), audit, locations, mode === 'mock' ? oci : mockConfig);
    assert.equal((await switched.createScanEvent(actor, input, 'synthetic-mode-check')).mail_job_id, stored.id);
    assert.equal((await readJob(db, stored.id)).deliveryMode, mode);
    assert.equal((await scanner.cancelScanEvent(actor, stored.scanEventId)).mail_status, 'canceled');
  }

  // Old manual/automatic claim statements do not know the transaction-local
  // protocol. Even a due job whose ID and tenant are known must stay untouched.
  const legacyClaim = job => db.$executeRaw`UPDATE mail_jobs SET status = 'processing',
    claim_attempt_id = ${randomUUID()}::uuid, claimed_at = CURRENT_TIMESTAMP
    WHERE id = ${job.id}::uuid AND tenant_id = ${job.tenantId}::uuid
    AND status = 'queued' AND scheduled_at <= CURRENT_TIMESTAMP`;
  for (const [stored, processor] of [['mock', real], ['oci', mock], [null, real]]) {
    const job = await dueJob(db, first, stored);
    if (stored) {
      await db.mailJob.update({ where: { id: job.id }, data: { scheduledAt: new Date(0) } });
      assert.equal(await legacyClaim(job), 0);
    }
    const result = await processJob(processor, job);
    assert.equal(result.status, 'failed');
    assert.equal(result.provider_result.error_message, 'MAIL_MODE_CHANGED');
    const blocked = await readJob(db, job.id);
    assert.equal(blocked.sentAt, null);
    assert.equal(blocked.scheduledAt, null);
    assert.equal(blocked.retryCount, job.retryCount);
    assert.equal(blocked.deliveryAttempts.length, 1);
    assert.equal(blocked.deliveryAttempts[0].status, 'blocked');
    assert.equal(blocked.deliveryAttempts[0].providerInvokedAt, null);
    await assert.rejects(processJob(stored === 'oci' ? real : mock, job), { status: 409 });
  }

  const historical = await dueJob(db, first, null);
  await db.mailDeliveryAttempt.create({ data: { tenantId: historical.tenantId, mailJobId: historical.id,
    status: 'retry_scheduled', providerInvokedAt: new Date(0), completedAt: new Date(1),
    rfcMessageId: '<prior@example.invalid>', errorCode: 'OCI_QUOTA_REJECTED' } });
  assert.equal((await processJob(mock, historical)).provider_result.error_message, 'MAIL_MODE_CHANGED');
  assert.equal(calls.size, 0);
  assert.equal(sentByMock.length, 0);
  const oldMock = await dueJob(db, first, null);
  await db.$executeRaw`UPDATE mail_jobs SET scheduled_at = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') + INTERVAL '30 seconds'
    WHERE id = ${oldMock.id}::uuid`;
  await assert.rejects(processJob(mock, oldMock), { status: 409 });
  await db.mailJob.update({ where: { id: oldMock.id }, data: { scheduledAt: new Date(0) } });
  assert.equal((await processJob(mock, oldMock)).status, 'sent');
  assert.deepEqual(sentByMock, [oldMock.id]);
  const oldWaiting = await dueJob(db, first, null);
  await db.$executeRaw`UPDATE mail_jobs SET status = 'waiting', retry_count = 0, scheduled_at = NULL,
    cancel_until = LOCALTIMESTAMP + INTERVAL '10 seconds', send_not_before = LOCALTIMESTAMP + INTERVAL '10 seconds'
    WHERE id = ${oldWaiting.id}::uuid`;
  await assert.rejects(processJob(mock, oldWaiting), { status: 409 });
  await db.$executeRaw`UPDATE mail_jobs SET cancel_until = LOCALTIMESTAMP - INTERVAL '1 second',
    send_not_before = LOCALTIMESTAMP - INTERVAL '1 second' WHERE id = ${oldWaiting.id}::uuid`;
  assert.equal((await processJob(mock, oldWaiting)).status, 'sent');
  const positive = await dueJob(db, other);
  await db.$executeRaw`UPDATE mail_jobs SET status = 'waiting', retry_count = 0, scheduled_at = NULL,
    send_not_before = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - INTERVAL '1 millisecond'
    WHERE id = ${positive.id}::uuid`;
  await assert.rejects(real.processQueuedMailJob(first.tenant.id, positive.id, null), { status: 404 });
  assert.equal((await processJob(real, positive)).status, 'sent');
  assert.equal(calls.size, 1);
  assert.equal(calls.get(positive.id).length, 1);

  const paused = Promise.withResolvers(), resume = Promise.withResolvers();
  const license = new LicenseService(db);
  const delayedCheck = {
    async checkTenantLicense(tenantId) {
      paused.resolve();
      await resume.promise;
      return license.checkTenantLicense(tenantId);
    },
    assertCanSend: status => license.assertCanSend(status),
  };
  const stale = await dueJob(db, other);
  // Keep a pending retry in the future under both positive and negative session offsets.
  await db.$executeRaw`UPDATE mail_jobs SET scheduled_at = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') + INTERVAL '30 seconds'
    WHERE id = ${stale.id}::uuid`;
  await assert.rejects(processJob(real, stale), { status: 409 });
  await db.mailJob.update({ where: { id: stale.id }, data: { scheduledAt: new Date(0) } });
  const firstWorker = processJob(worker(db, fake, oci, delayedCheck), stale);
  const outcome = Promise.allSettled([firstWorker]);
  try {
    await Promise.race([paused.promise, firstWorker.then(() => assert.fail('worker did not pause'))]);
    const [stamp] = await db.$queryRaw`SELECT claimed_at BETWEEN (statement_timestamp() AT TIME ZONE 'UTC') - INTERVAL '60 seconds'
      AND (statement_timestamp() AT TIME ZONE 'UTC') + INTERVAL '1 millisecond' AS fresh FROM mail_jobs WHERE id = ${stale.id}::uuid`;
    assert.equal(stamp.fresh, true, 'a new OCI claim must carry the UTC database timestamp');
    const pinned = await readJob(db, stale.id);
    assert.deepEqual(pinned.deliveryAttempts[0].claimedAt, pinned.claimedAt);
    assert.equal(await mock.recoverStaleProcessingJobs(), 0, 'a fresh claim must stay with its owner');
    await db.$executeRaw`UPDATE mail_jobs SET claimed_at = (statement_timestamp() AT TIME ZONE 'UTC') - INTERVAL '61 seconds'
      WHERE id = ${stale.id}::uuid`;
    assert.equal(await mock.recoverStaleProcessingJobs(), 1, 'the expired claim must be recovered');
    assert.equal((await processJob(mock, stale)).provider_result.error_message, 'MAIL_MODE_CHANGED');
  } finally {
    resume.resolve();
    await outcome;
  }
  await assert.rejects(firstWorker, { status: 409 });
  assert.deepEqual((await readJob(db, stale.id)).deliveryAttempts.map(a => a.status).sort(), ['abandoned', 'blocked']);
  assert(!calls.has(stale.id));
  await checkScanTransport(db, [first, other]);
  console.log('Pinned scan modes, unchanged templates, idempotency/cancellation, old claim guard, cross-tenant, mode-switch retries and legacy NULL rows passed with in-memory providers.');
}

await admin.connect();
try {
  const { rows: [version] } = await admin.query("SELECT current_setting('server_version') AS version, current_setting('server_version_num')::int AS number");
  assert.equal(Math.floor(version.number / 10000), 16, 'Requires PG16');
  await admin.query(`CREATE DATABASE "${database}"`);
  try {
    if (process.argv[2] === '--mode-pinning') {
      await admin.query(`ALTER DATABASE "${database}" SET timezone TO 'Asia/Tokyo'`);
    }
    url.pathname = '/' + database;
    process.env.DATABASE_URL = url.href;
    execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], {
      cwd: new URL('..', import.meta.url), stdio: 'pipe',
    });
    if (process.argv[2] === '--mode-pinning') {
      const db = new PrismaService();
      try { await checkModePinning(db); } finally { await db.$disconnect(); }
    } else {
      await exercise();
    }
    console.log('PASS PostgreSQL', version.version);
  } finally {
    await admin.query(`DROP DATABASE "${database}"`);
  }
} finally {
  await admin.end();
}
