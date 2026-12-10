import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { syntheticSeedDatabaseUrls } from './synthetic-subscriptions-test-db.mjs';
import { exerciseStagingBulkDispatch } from './staging-bulk-dispatch-check.mjs';
import { checkGlobalMailUpgrade } from './global-bulk-upgrade-check.mjs';
import { PrismaService } from '../dist/prisma.service.js';
import { BulkMailService } from '../dist/bulk-mail/bulk-mail.service.js';
import { BulkMailProcessor } from '../dist/bulk-mail/bulk-mail-processor.service.js';
import { MockBulkMailProvider } from '../dist/bulk-mail/mock-bulk-mail.provider.js';
import { RecordRetentionService } from '../dist/retention/record-retention.service.js';
import { AuditService } from '../dist/audit/audit.service.js';
import { LocationAccessService } from '../dist/location-access/location-access.service.js';
import { LicenseService } from '../dist/license/license.service.js';
import { MailJobsService } from '../dist/mail-jobs/mail-jobs.service.js';
import { parseMailProviderConfig, selectMailProvider } from '../dist/mail-jobs/mail-provider.config.js';

assert.equal(process.env.APP_ENV, 'test');
assert.equal(process.env.MAIL_PROVIDER, 'mock');
assert.equal(process.env.REAL_MAIL_SEND_ENABLED, 'false');
process.env.MAIL_MOCK_SEND_RESULT = 'success';
const { adminUrl, databaseName, databaseUrl } = syntheticSeedDatabaseUrls(process.env.DATABASE_URL);
process.env.JWT_SECRET = randomBytes(32).toString('hex');
const code = bytes => randomBytes(bytes).toString('hex').toUpperCase();
const subject = 'Synthetic notice';
const body = 'First line\nSecond line';
const mock = new MockBulkMailProvider();
const calls = [];
let submit = input => mock.submit(input);
const provider = { submit(input) { calls.push(input); return submit(input); } };

async function exercise(db, otherDb) {
  assert.equal((await db.$queryRaw`SELECT current_setting('TimeZone') AS zone`)[0].zone, 'Pacific/Honolulu');
  const processor = new BulkMailProcessor(db, provider);
  const second = new BulkMailProcessor(otherDb, provider);
  const service = new BulkMailService(db, new LocationAccessService(db, new AuditService(db)));
  async function batch(count = 1, shared = false) {
    const tenantId = randomUUID();
    const actorId = randomUUID();
    const locationId = randomUUID();
    await db.tenant.create({ data: {
      id: tenantId, name: 'Synthetic tenant', tenantCode: code(5), locationLimit: 1,
      subscription: { create: { plan: 'synthetic', status: 'trial', startAt: new Date(0), endAt: new Date('2099-01-01') } },
    } });
    await db.user.create({ data: { id: actorId, tenantId, role: 'operator', username: 'sender', passwordHash: 'synthetic' } });
    await db.location.create({ data: { id: locationId, tenantId, locationCode: code(4), name: 'Synthetic location' } });
    await db.operatorLocationAssignment.create({ data: { tenantId, locationId, operatorId: actorId } });
    const people = Array.from({ length: count }, (_, i) => {
      const personCode = code(6);
      return { id: randomUUID(), tenantId, locationId, personCode, scanCode: personCode,
        personName: 'Synthetic ' + i, email: 'user' + (shared && i === 2 ? 0 : i) + '@example.invalid' };
    });
    await db.personMapping.createMany({ data: people });
    const user = { tenant_id: tenantId, user_id: actorId, role: 'operator' };
    const { preview_id } = await service.preview(user, { person_ids: people.map(p => p.id), subject, body });
    const { id } = await service.confirm(user, preview_id);
    return { id, tenantId, actorId, locationId, people, user };
  }
  const groups = b => db.bulkMailGroup.findMany({ where: { batchId: b.id, tenantId: b.tenantId },
    orderBy: { position: 'asc' }, include: { attempts: { orderBy: { createdAt: 'asc' } } } });
  const forceDue = g => db.bulkMailGroup.update({ where: { id: g.id }, data: { scheduledAt: new Date(0) } });
  function reset() { calls.length = 0; submit = input => mock.submit(input); }

  const shared = await batch(3, true);
  assert.equal(await db.bulkMailConsent.count({ where: { tenantId: shared.tenantId } }), 0);
  await Promise.all([processor.processDueGroups(), second.processDueGroups()]);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].bcc.toSorted(), ['user0@example.invalid', 'user1@example.invalid']);
  assert.equal(calls[0].subject, subject);
  assert.equal(calls[0].body, body);
  const [deduped] = await groups(shared);
  assert.equal(deduped.attempts.length, 1);
  assert.equal(deduped.attempts[0].acceptedCount, 2);
  assert.equal(Object.keys(deduped.attempts[0].results.targets).length, 2);
  assert(!JSON.stringify(deduped.attempts[0].results).includes('@example.invalid'));

  reset();
  const large = await batch(51);
  await Promise.all([processor.processDueGroups(), second.processDueGroups()]);
  assert.deepEqual(calls.map(c => c.bcc.length), [50, 1]);
  assert.equal(new Set(calls.flatMap(c => c.bcc)).size, 51);
  assert.deepEqual((await groups(large)).map(g => g.attempts.length), [1, 1]);
  assert.equal(await db.mailJob.count(), 0);
  assert.equal(await db.scanEvent.count(), 0);
  console.log('Concurrent workers: 3 people / 2 addresses / 1 call; 51 addresses / 2 disjoint calls of 50+1. Scan jobs and events: 0.');

  reset();
  const partial = await batch(2);
  submit = input => ({ kind: 'accepted', messageId: input.messageId, accepted: [input.bcc[0]], suppressed: [input.bcc[1]] });
  await processor.processDueGroups();
  await second.processDueGroups();
  const [partialGroup] = await groups(partial);
  assert.equal(partialGroup.status, 'partial');
  assert.equal(calls.length, 1);
  assert.equal(partialGroup.attempts[0].acceptedCount, 1);
  assert.equal(partialGroup.attempts[0].suppressedCount, 1);
  assert.deepEqual(Object.values(partialGroup.attempts[0].results.targets).toSorted(), ['accepted', 'suppressed']);

  reset();
  const transient = await batch();
  const rejection = (input, code) => ({ kind: 'rejected', messageId: input.messageId, code, accepted: [], suppressed: [] });
  submit = input => rejection(input, '429');
  for (const delay of [30_000, 120_000, 600_000]) {
    await processor.processDueGroups();
    const [g] = await groups(transient);
    assert.equal(g.status, 'queued');
    assert.equal(g.scheduledAt - g.attempts.at(-1).completedAt, delay);
    assert.equal(await second.processDueGroups(), 0);
    await forceDue(g);
  }
  await second.processDueGroups();
  assert.equal((await groups(transient))[0].status, 'failed');
  assert.equal(calls.length, 4);
  assert.equal(new Set(calls.map(c => c.messageId)).size, 4);

  reset();
  const permanent = await batch();
  submit = input => rejection(input, 'permanent');
  await processor.processDueGroups();
  assert.equal((await groups(permanent))[0].status, 'failed');
  assert.equal(await second.processDueGroups(), 0);
  assert.equal(calls.length, 1);

  reset();
  const lost = await batch(51);
  submit = () => { throw new Error('Synthetic lost response'); };
  await processor.processDueGroups();
  assert.deepEqual((await groups(lost)).map(g => g.status), ['delivery_unknown', 'stopped']);
  assert.equal(await second.processDueGroups(), 0);
  assert.equal(calls.length, 1);

  reset();
  const crash = await batch(51);
  // Lose the completion transaction AFTER the synchronous provider has returned.
  await db.$executeRawUnsafe(`CREATE FUNCTION synthetic_fail_completion() RETURNS TRIGGER LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'synthetic lost completion'; END $$`);
  await db.$executeRawUnsafe(`CREATE TRIGGER synthetic_completion BEFORE UPDATE ON bulk_mail_attempts
    FOR EACH ROW WHEN (NEW.status = 'accepted') EXECUTE FUNCTION synthetic_fail_completion()`);
  await assert.rejects(processor.processDueGroups());
  assert.equal(calls.length, 1);
  await db.$executeRawUnsafe('DROP TRIGGER synthetic_completion ON bulk_mail_attempts');
  const [stale] = await groups(crash);
  assert.equal(stale.status, 'processing');
  assert.equal(stale.attempts[0].status, 'processing');
  await db.bulkMailGroup.update({ where: { id: stale.id }, data: { claimedAt: new Date(0) } });
  await second.processDueGroups();
  const [recovered, untouched] = await groups(crash);
  assert.equal(recovered.status, 'delivery_unknown');
  assert.equal(recovered.attempts[0].status, 'delivery_unknown');
  assert.equal(recovered.attempts[0].providerCallClosedAt, null);
  assert.ok(recovered.attempts[0].quotaReservedAt);
  assert.equal(untouched.status, 'stopped');
  assert.equal(await processor.processDueGroups(), 0);
  assert.equal(calls.length, 1);
  console.log('One accepted / one suppressed, 30s/2m/10m retry cap, permanent rejection, unknown reply and interrupted-claim recovery passed.');

  reset();
  const canceled = await batch();
  submit = input => rejection(input, '429');
  await processor.processDueGroups();
  await service.stop(canceled.user, canceled.id);
  assert.equal((await groups(canceled))[0].status, 'canceled');
  assert.equal(await second.processDueGroups(), 0);
  assert.equal(calls.length, 1);

  reset();
  const concurrentStop = await batch(51);
  submit = input => rejection(input, '429');
  await Promise.all([processor.processDueGroups(1), service.stop(concurrentStop.user, concurrentStop.id)]);
  const stoppedGroups = await groups(concurrentStop);
  assert(stoppedGroups.every(g => ['canceled', 'stopped'].includes(g.status)));
  assert(calls.length <= 1);
  assert.equal(await second.processDueGroups(), 0);

  // Pause the real dispatch transaction after the mock response while it still
  // holds the batch lock. Establish the stop transaction before allowing commit.
  async function stopDuringWriteback(submitResult, expectedFirst, expectedSecond) {
    reset();
    submit = submitResult;
    const b = await batch(51);
    const barrier = new Client({ connectionString: process.env.DATABASE_URL });
    await barrier.connect();
    async function waitForBlockedBy(pid) {
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const result = await barrier.query('SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid]);
        if (result.rows.length) return result.rows[0].pid;
        await new Promise(done => setTimeout(done, 10));
      }
      throw new Error('Expected transaction did not wait on the synthetic PostgreSQL barrier.');
    }
    const work = [];
    try {
      await barrier.query(`CREATE FUNCTION wait_bulk_writeback() RETURNS TRIGGER LANGUAGE plpgsql AS $$
        BEGIN PERFORM pg_advisory_xact_lock(310259); RETURN NEW; END $$`);
      await barrier.query(`CREATE TRIGGER wait_bulk_writeback BEFORE UPDATE ON bulk_mail_groups FOR EACH ROW
        WHEN (OLD.status = 'processing' AND NEW.status IN ('queued','accepted','delivery_unknown'))
        EXECUTE FUNCTION wait_bulk_writeback()`);
      const { rows: [holder] } = await barrier.query('SELECT pg_backend_pid() AS pid, pg_advisory_lock(310259)');
      work.push(processor.processDueGroups(1));
      const writer = await waitForBlockedBy(holder.pid);
      work.push(service.stop(b.user, b.id));
      await waitForBlockedBy(writer);
      await barrier.query('SELECT pg_advisory_unlock(310259)');
      await Promise.all(work);
    } finally {
      await barrier.query('SELECT pg_advisory_unlock_all()');
      await Promise.allSettled(work);
      await barrier.query('DROP TRIGGER IF EXISTS wait_bulk_writeback ON bulk_mail_groups');
      await barrier.query('DROP FUNCTION IF EXISTS wait_bulk_writeback()');
      await barrier.end();
    }
    const [first, rest] = await groups(b);
    assert.deepEqual([first.status, rest.status], [expectedFirst, expectedSecond], 'stop observes the committed provider result');
    assert(first.scheduledAt === null && rest.scheduledAt === null);
    assert.ok((await db.bulkMailBatch.findUniqueOrThrow({ where: { id: b.id } })).stoppedAt);
    assert.equal(first.attempts.length, 1);
    assert.equal(first.attempts[0].status, expectedFirst === 'canceled' ? 'temporary_rejection' : expectedFirst);
    assert.equal(first.attempts[0].acceptedCount, expectedFirst === 'accepted' ? 50 : 0);
    assert.equal(rest.attempts.length, 0);
    assert.equal(calls.length, 1);
    assert.equal(await second.processDueGroups(), 0);
  }
  await stopDuringWriteback(input => rejection(input, '429'), 'canceled', 'canceled');
  await stopDuringWriteback(input => mock.submit(input), 'accepted', 'canceled');
  await stopDuringWriteback(() => { throw new Error('Lost reply'); }, 'delivery_unknown', 'stopped');
  reset();
  const leftover = await batch();
  await service.stop(leftover.user, leftover.id);
  // Recreate the pre-fix state: the stop audit exists but one due group was missed.
  await db.bulkMailGroup.updateMany({ where: { batchId: leftover.id }, data: { status: 'queued', scheduledAt: new Date(0) } });
  await service.stop(leftover.user, leftover.id);
  const [repaired] = await groups(leftover);
  assert.equal(repaired.status, 'canceled');
  assert.equal(repaired.scheduledAt, null);
  assert.equal(await db.auditLog.count({ where: { resourceId: leftover.id, action: 'bulk_mail.stop' } }), 1);
  assert.equal(await processor.processDueGroups(), 0);
  assert.equal(calls.length, 0);
  console.log('Barrier-controlled stop races: 429, accepted and unknown attempts retain their observed outcome.');

  const foreign = await batch();
  await service.stop(foreign.user, foreign.id);
  const gates = {
    tenant: b => db.tenant.update({ where: { id: b.tenantId }, data: { status: 'inactive' } }),
    actor: b => db.user.update({ where: { id: b.actorId }, data: { status: 'inactive' } }),
    assignment: b => db.operatorLocationAssignment.deleteMany({ where: { operatorId: b.actorId } }),
    suspended: b => db.subscription.update({ where: { tenantId: b.tenantId }, data: { status: 'suspended' } }),
    expired: b => db.subscription.update({ where: { tenantId: b.tenantId }, data: { status: 'expired' } }),
    endAt: b => db.subscription.update({ where: { tenantId: b.tenantId }, data: { endAt: new Date() } }),
    startAt: b => db.subscription.update({ where: { tenantId: b.tenantId }, data: { startAt: new Date('2098-01-01') } }),
    location: b => db.location.update({ where: { id: b.locationId }, data: { status: 'inactive' } }),
    person: b => db.personMapping.update({ where: { id: b.people[0].id }, data: { status: 'inactive' } }),
    email: b => db.personMapping.update({ where: { id: b.people[0].id }, data: { email: 'changed@example.invalid' } }),
    legacyMissingConsent: b => db.bulkMailBatch.update({ where: { id: b.id, tenantId: b.tenantId },
      data: { requiresLegacyConsent: true } }),
    optOut: b => db.bulkMailOptOut.create({ data: { tenantId: b.tenantId, email: b.people[0].email.toUpperCase() } }),
    foreignPerson: b => db.bulkMailRecipient.updateMany({ where: { batchId: b.id }, data: { personId: foreign.people[0].id } }),
    foreignLocation: b => db.bulkMailRecipient.updateMany({ where: { batchId: b.id }, data: { locationId: foreign.locationId } }),
  };
  for (const [name, block] of Object.entries(gates)) {
    reset();
    const b = await batch();
    await block(b);
    await processor.processDueGroups();
    assert.equal(calls.length, 0, name);
    const [g] = await groups(b);
    assert.equal(g.status, 'stopped', name);
    assert.equal(g.attempts[0].status, 'not_submitted', name);
    assert.equal(g.attempts[0].quotaReservedAt, null, name);
  }
  reset();
  const midBatch = await batch(51);
  await processor.processDueGroups(1);
  await gates.assignment(midBatch);
  await second.processDueGroups();
  assert.deepEqual((await groups(midBatch)).map(g => g.status), ['accepted', 'stopped']);
  await db.operatorLocationAssignment.create({ data: { tenantId: midBatch.tenantId, locationId: midBatch.locationId, operatorId: midBatch.actorId } });
  assert.equal(await processor.processDueGroups(), 0);
  assert.equal(calls.length, 1);

  reset();
  const retryOptOut = await batch();
  submit = input => rejection(input, '429');
  await processor.processDueGroups();
  await gates.optOut(retryOptOut);
  await forceDue((await groups(retryOptOut))[0]);
  await second.processDueGroups();
  assert.equal((await groups(retryOptOut))[0].status, 'stopped');
  assert.equal(calls.length, 1);
  console.log('Mock first call and retries without consent rows, retry cancellation, scope gates, revoked second group and opt-out before retry passed. Real provider calls: 0.');

  reset();
  const near = await batch();
  const [nearGroup] = await groups(near);
  await db.subscription.update({ where: { tenantId: near.tenantId }, data: {
    startAt: new Date(Date.now() - 10_000), endAt: new Date(Date.now() + 10_000),
  } });
  await db.bulkMailGroup.update({ where: { id: nearGroup.id }, data: { scheduledAt: new Date(Date.now() - 1_000) } });
  assert.equal(await processor.processDueGroups(), 1);
  assert.equal((await groups(near))[0].status, 'accepted');

  let scanCalls = 0;
  const scanProvider = { async send() { scanCalls++; return { provider: 'sandbox', success: true }; } };
  const scanAudit = new AuditService(otherDb);
  const scanService = new MailJobsService(otherDb, new LicenseService(otherDb), scanProvider, scanAudit,
    new LocationAccessService(otherDb, scanAudit), { kind: 'mock' });
  async function readyScan(b) {
    const keys = { tenantId: b.tenantId, personMappingId: b.people[0].id, locationId: b.locationId };
    const scan = await db.scanEvent.create({ data: { ...keys, scanCode: b.people[0].scanCode,
      scanType: 'entry', rawPayload: 'synthetic', receivedAt: new Date(0) } });
    return db.mailJob.create({ data: { ...keys, scanEventId: scan.id, tenantNameSnapshot: 'Synthetic',
      locationNameSnapshot: 'Synthetic', personNameSnapshot: 'Synthetic', personCodeSnapshot: b.people[0].personCode,
      actionSnapshot: 'entry', toEmail: b.people[0].email, subject, body, templateKey: 'synthetic',
      status: 'queued', scheduledAt: new Date(0), createdAt: new Date(0),
      cancelUntil: new Date(10_000), sendNotBefore: new Date(10_000) } });
  }
  const runScan = s => scanService.processQueuedMailJob(s.tenantId, s.id, null);
  async function budget(requestsPerMinute, addressesPerMinute, addressesPerDay) {
    reset();
    scanCalls = 0;
    // Age previous reservations in this private fixture instead of waiting for UTC rollover.
    await db.bulkMailAttempt.updateMany({ where: { quotaReservedAt: { not: null } }, data: { quotaReservedAt: new Date(0) } });
    await db.mailDeliveryAttempt.updateMany({ where: { providerInvokedAt: { not: null } }, data: { providerInvokedAt: new Date(0) } });
    await db.mockMailRetiredUsage.deleteMany();
    await db.mockMailQuota.update({ where: { id: 1 }, data: { requestsPerMinute, addressesPerMinute, addressesPerDay } });
    const [{ now }] = await db.$queryRaw`SELECT statement_timestamp() AT TIME ZONE 'UTC' AS now`;
    if (now.getUTCSeconds() >= 58) await new Promise(done => setTimeout(done, 60_020 - now.getTime() % 60_000));
  }
  await budget(10, 2, 10);
  const sized = await batch(3);
  const initialGroups = await groups(sized);
  assert.equal(initialGroups.length, 2, 'confirmation sizes groups to the configured window');
  await Promise.all([processor.processDueGroups(), second.processDueGroups()]);
  await processor.processDueGroups();
  assert.deepEqual(calls.map(c => c.bcc.length), [2]);
  const firstWindow = [...calls[0].bcc];
  const pending = (await groups(sized)).find(g => g.status === 'queued');
  assert.equal(pending.attempts[0].results.reason, 'mock_address_limit');
  const realWindow = process.argv.includes('--wait-for-window');
  if (realWindow) {
    // Observe a real UTC rollover without modifying the reservation or due date.
    calls.length = 0;
    await db.$queryRaw`SELECT 1::int FROM pg_sleep(GREATEST(0,
      EXTRACT(EPOCH FROM (${pending.scheduledAt}::timestamp - (statement_timestamp() AT TIME ZONE 'UTC')))))`;
  } else {
    await budget(10, 2, 10);
    await forceDue(pending);
  }
  await Promise.all([processor.processDueGroups(), second.processDueGroups()]);
  assert.deepEqual(calls.map(c => c.bcc.length), [1]);
  assert.equal(new Set([...firstWindow, ...calls[0].bcc]).size, 3);
  const finished = (await groups(sized)).filter(g => g.status === 'accepted');
  assert.equal(finished.length, 2);
  if (realWindow) {
    const reservations = finished.map(g => g.attempts.find(a => a.status === 'accepted').quotaReservedAt);
    assert(Math.floor(reservations[0].getTime() / 60_000) < Math.floor(reservations[1].getTime() / 60_000));
    console.log('Observed two real UTC minute windows with unmodified due dates: two calls covering 2 and 1 distinct addresses.');
  }

  await budget(10, 50, 100);
  const reduced = await batch(3);
  assert.equal((await groups(reduced)).length, 1);
  await budget(10, 40, 2);
  submit = input => ({ ...mock.submit(input), accepted: input.bcc.slice(0, 1), suppressed: input.bcc.slice(1) });
  await Promise.all([processor.processDueGroups(), second.processDueGroups()]);
  await processor.processDueGroups();
  assert.deepEqual(calls.map(c => c.bcc.length), [2]);
  const completedPair = [...calls[0].bcc];
  const [partialPair, dayRemainder] = await groups(reduced);
  assert.equal(partialPair.status, 'partial');
  assert.equal(partialPair.attempts[0].suppressedCount, 1);
  assert.equal(dayRemainder.attempts[0].results.reason, 'mock_daily_address_limit');
  await budget(10, 40, 2);
  await forceDue(dayRemainder);
  await second.processDueGroups();
  assert.deepEqual(calls.map(c => c.bcc.length), [1]);
  assert(!completedPair.includes(calls[0].bcc[0]));
  assert.equal((await groups(reduced))[0].attempts.length, 1);

  await budget(10, 50, 100);
  const retrySplit = await batch(3);
  submit = input => rejection(input, '429');
  await processor.processDueGroups();
  const [rejectedGroup] = await groups(retrySplit);
  const rejectedEvidence = rejectedGroup.attempts[0];
  await budget(10, 2, 100);
  await forceDue(rejectedGroup);
  await processor.processDueGroups();
  assert.deepEqual(calls.map(c => c.bcc.length), [2]);
  const afterReject = await groups(retrySplit);
  assert.equal(afterReject[0].status, 'regrouped');
  assert.deepEqual(afterReject[0].attempts[0].results, rejectedEvidence.results);
  assert.equal(afterReject[0].attempts[0].targetCount, 3);
  assert(afterReject.slice(1).every(g => g.retryCount === 1));
  await budget(10, 2, 100);
  await forceDue(afterReject[2]);
  await second.processDueGroups();
  assert.deepEqual(calls.map(c => c.bcc.length), [1]);

  // This completed batch includes an empty original group whose three target
  // snapshots moved to the replacement groups after a closed 429.
  const retention = new RecordRetentionService(db);
  await db.bulkMailBatch.update({ where: { id: retrySplit.id }, data: { createdAt: new Date('2000-01-01') } });
  process.env.APP_ENV = 'production';
  try {
    await db.bulkMailAttempt.update({ where: { id: rejectedEvidence.id }, data: { providerCallClosedAt: null } });
    assert.equal(await retention.purgeBulkFamily(retrySplit.tenantId, retrySplit.id), 'blocked');
    await db.bulkMailAttempt.update({ where: { id: rejectedEvidence.id }, data: { providerCallClosedAt: rejectedEvidence.providerCallClosedAt } });
    assert.equal(await retention.purgeBulkFamily(retrySplit.tenantId, retrySplit.id), 'deleted');
    assert.equal(await db.bulkMailAttempt.count({ where: { tenantId: retrySplit.tenantId } }), 0);
    assert.deepEqual(calls.map(c => c.bcc.length), [1]);
  } finally {
    process.env.APP_ENV = 'test';
  }

  await budget(10, 0, 100);
  const zero = await batch(3);
  for (let i = 0; i < 4; i++) {
    await processor.processDueGroups();
    const [paused] = await groups(zero);
    assert.equal(paused.attempts.length, 1);
    assert.equal(paused.attempts[0].status, 'deferred');
    assert.equal(paused.retryCount, 0);
    assert.equal(calls.length, 0);
    await forceDue(paused);
  }
  await service.stop(zero.user, zero.id);
  console.log('Capacity 2: 3 distinct addresses complete 2+1 across windows; live reduction, 429 re-partition, suppression/no replay and zero quota passed.');

  await budget(1, 20, 50);
  const race = await batch(2);
  const scan = await readyScan(race);
  // Exercise the staging selectors on this same local, disposable database.
  // The fake real-provider factory makes even attempted construction observable.
  try {
    process.env.APP_ENV = 'staging';
    const config = parseMailProviderConfig(process.env);
    const selected = await selectMailProvider(config, scanProvider, async () => {
      throw new Error('Staging mock must never construct a real mail provider');
    });
    assert.equal(config.kind, 'mock');
    assert.equal(selected, scanProvider);
    const stagingScan = new MailJobsService(otherDb, new LicenseService(otherDb), selected, scanAudit,
      new LocationAccessService(otherDb, scanAudit), config);
    await Promise.all([processor.processDueGroups(), stagingScan.processQueuedMailJob(scan.tenantId, scan.id, null)]);
  } finally {
    process.env.APP_ENV = 'test';
  }
  assert.equal(calls.length + scanCalls, 1);
  const [raceGroup] = await groups(race);
  const scanAttempt = await db.mailDeliveryAttempt.findFirstOrThrow({ where: { mailJobId: scan.id } });
  if (scanCalls) {
    assert.equal(raceGroup.status, 'queued');
    assert.equal(raceGroup.attempts[0].results.reason, 'mock_request_limit');
    assert.equal(raceGroup.retryCount, 0);
    assert.equal(raceGroup.scheduledAt.getTime() % 60_000, 0);
    await service.stop(race.user, race.id);
  } else {
    assert.equal(raceGroup.status, 'accepted');
    assert.equal(scanAttempt.errorCode, 'mock_request_limit');
    assert.equal(scanAttempt.providerInvokedAt, null);
    assert.equal((await db.mailJob.findUniqueOrThrow({ where: { id: scan.id } })).scheduledAt.getTime() % 60_000, 0);
  }
  await budget(10, 2, 100);
  const addr = await batch(3, true);
  await processor.processDueGroups();
  const blockedScan = await readyScan(addr);
  assert.equal((await runScan(blockedScan)).status, 'queued');
  assert.equal(calls.length, 1);
  assert.equal(scanCalls, 0);
  assert.equal((await db.mailDeliveryAttempt.findFirstOrThrow({ where: { mailJobId: blockedScan.id } })).errorCode, 'mock_address_limit');

  await budget(10, 100, 2);
  const day = await batch(2);
  const dayScan = await readyScan(day);
  assert.equal((await runScan(dayScan)).status, 'sent');
  await processor.processDueGroups();
  const [deferred] = await groups(day);
  assert.equal(calls.length, 0);
  assert.equal(deferred.attempts[0].results.reason, 'mock_daily_address_limit');
  assert.equal(deferred.scheduledAt.getTime() % 86_400_000, 0);
  assert.equal(deferred.attempts[0].quotaReservedAt, null);
  assert.equal(deferred.retryCount, 0);
  await budget(10, 100, 2);
  await forceDue(deferred);
  assert.equal(await second.processDueGroups(), 1);
  assert.equal((await groups(day))[0].status, 'accepted');
  assert.equal(calls.length, 1);

  await budget(10, 20, 50);
  await db.$executeRawUnsafe('ALTER TABLE mock_mail_quotas RENAME TO synthetic_unavailable_policy');
  const unreadable = await batch();
  const unreadableScan = await readyScan(unreadable);
  await processor.processDueGroups();
  await runScan(unreadableScan);
  const [noQuota] = await groups(unreadable);
  assert.equal(noQuota.attempts[0].results.reason, 'mock_quota_unavailable');
  assert.equal(noQuota.status, 'queued');
  assert.equal((await db.mailDeliveryAttempt.findFirstOrThrow({ where: { mailJobId: unreadableScan.id } })).errorCode, 'mock_quota_unavailable');
  assert.equal(calls.length + scanCalls, 0);
  await db.$executeRawUnsafe('ALTER TABLE synthetic_unavailable_policy RENAME TO mock_mail_quotas');
  await exerciseStagingBulkDispatch(db, otherDb, service, batch, readyScan);
  console.log('UTC stored timestamps in Honolulu session: due/expiry/retry passed. Scan + bulk share 1 request slot; minute/day address limits, rollover, unreadable configuration and no-call release passed.');
}

const admin = new Client({ connectionString: adminUrl.href });
await admin.connect();
try {
  await checkGlobalMailUpgrade(admin, process.env.DATABASE_URL);
  await admin.query('CREATE DATABASE "' + databaseName + '"');
  try {
    await admin.query('ALTER DATABASE "' + databaseName + '" SET timezone TO \'Pacific/Honolulu\'');
    process.env.DATABASE_URL = databaseUrl.href;
    execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], { stdio: 'pipe' });
    const db = new PrismaService();
    const otherDb = new PrismaService();
    try {
      await exercise(db, otherDb);
    } finally {
      await Promise.all([db.$disconnect(), otherDb.$disconnect()]);
    }
  } finally {
    await admin.query('DROP DATABASE "' + databaseName + '"');
  }
} finally {
  await admin.end();
}
