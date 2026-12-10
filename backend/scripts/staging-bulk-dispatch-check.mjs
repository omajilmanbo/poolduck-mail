import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { OciBulkMailProcessor } from '../dist/bulk-mail/oci-bulk-mail-processor.service.js';
import { submitOciBulkWithTransport } from '../dist/bulk-mail/oci-bulk-mail.provider.js';
import { OciMailRateLimiter } from '../dist/mail-jobs/oci-mail-rate-limiter.js';
import { CLAIM_DUE_MAIL_JOB_SQL } from '../dist/mail-jobs/mail-job-claim.sql.js';

// Called only by the local disposable PG16 fixture. Workers receive this fake
// provider directly; the SDK serialization check uses an in-memory HTTP transport.
export async function exerciseStagingBulkDispatch(db, otherDb, service, makeFixture, readyScan) {
  const fixture = await makeFixture(3, true);
  const other = await makeFixture(1);
  const outside = await makeFixture(3);
  const { tenantId, people, user } = fixture;
  const oldPreview = await service.preview(user, {
    person_ids: [people[0].id], subject: 'Mock draft', body: 'Synthetic',
  });
  const recipients = people.slice(0, 2).map(p => ({ personId: p.id, email: p.email }));
  recipients[0].email = recipients[0].email.toUpperCase();
  await db.personMapping.updateMany({ where: { id: { in: [people[0].id, people[2].id] } },
    data: { email: recipients[0].email } });
  await db.personMapping.update({ where: { id: other.people[0].id }, data: { email: recipients[0].email } });
  assert.equal(await db.bulkMailConsent.count({ where: { tenantId: { in: [tenantId, other.tenantId] } } }), 0);
  const env = { APP_ENV: 'staging', NODE_ENV: 'development', CI: 'false',
    MAIL_PROVIDER: 'oci_email_delivery_https', REAL_MAIL_SEND_ENABLED: 'true',
    OCI_EMAIL_REGION: 'ap-tokyo-1', OCI_EMAIL_SENDER_COMPARTMENT_ID: 'ocid1.compartment.oc1..synthetic',
    OCI_EMAIL_FROM_ADDRESS: 'fake@example.invalid', OCI_EMAIL_MESSAGE_ID_DOMAIN: 'example.invalid',
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  const calls = [];
  const accepted = input => ({
    status: 'accepted', targetStates: input.bcc.map(() => 'accepted'), providerMessageId: input.messageId,
    envelopeId: randomUUID(), opcRequestId: randomUUID(),
  });
  let submit = accepted;
  const fake = { async submit(config, input) {
    const attempt = await otherDb.bulkMailAttempt.findUniqueOrThrow({ where: { id: input.attemptId } });
    assert.equal(attempt.status, 'invoked');
    assert.equal(attempt.rfcMessageId, input.messageId);
    assert.equal(attempt.quotaReservedAt, null);
    assert(attempt.providerInvokedAt && !attempt.completedAt && !attempt.providerCallClosedAt);
    assert.equal(Object.keys(attempt.results.targets).length, input.bcc.length);
    calls.push(input);
    return submit(input, config);
  } };
  const first = new OciBulkMailProcessor(db, fake);
  const second = new OciBulkMailProcessor(otherDb, fake);
  async function group(id, position = 0) {
    return db.bulkMailGroup.findFirstOrThrow({ where: { batchId: id, position }, include: {
      attempts: { orderBy: { createdAt: 'asc' } },
    } });
  }
  const draft = (selected = people) => ({ person_ids: selected.map(p => p.id),
    subject: 'Synthetic group', body: 'Fictional content.' });
  const newPreview = async selected => {
    const p = await service.preview(user, draft(selected));
    assert(!Object.hasOwn(p, 'delivery_mode'));
    return p.preview_id;
  };
  const confirm = token => service.confirm(user, token);
  const batch = async selected => (await confirm(await newPreview(selected))).id;
  async function partitionAtSecondAddress(id) {
    const secondGroup = await db.bulkMailGroup.create({ data: { tenantId, batchId: id,
      status: 'global_oci_queued', position: 1 } });
    await db.bulkMailRecipient.updateMany({ where: { tenantId, batchId: id, personId: people[1].id },
      data: { groupId: secondGroup.id } });
  }
  async function reach(id, status, worker = first, position = 0) {
    for (let i = 0; i < 150; i++) {
      await worker.processDueGroups();
      const row = await group(id, position);
      if (row.status === status) return row;
      await delay(20);
    }
    assert.fail('Expected group status ' + status);
  }
  Object.assign(process.env, env);
  try {
    await assert.rejects(() => service.confirm(user, oldPreview.preview_id));
    const otherPreview = await service.preview(other.user, draft(other.people));
    await assert.rejects(() => service.preview(user, draft(other.people)));
    const preview = await newPreview();
    assert((await service.recipients(other.user)).locations.length > 0);
    await assert.rejects(() => service.confirm(user, otherPreview.preview_id));
    const [one, duplicate] = await Promise.all([confirm(preview), confirm(preview)]);
    assert.deepEqual(one, duplicate);
    assert.equal((await group(one.id)).attempts.length, 0);
    assert.equal((await group(one.id)).status, 'global_oci_queued');
    const signedBatch = await db.bulkMailBatch.findUniqueOrThrow({ where: { id: one.id } });
    assert.equal(signedBatch.deliveryMode, 'oci');
    const [binding] = await db.$queryRaw`SELECT route_key FROM bulk_mail_batches WHERE id = ${one.id}::uuid`;
    assert.equal(binding.route_key, null);
    submit = input => ({ ...accepted(input), status: 'partial', targetStates: ['accepted', 'suppressed'] });
    await Promise.all([first.processDueGroups(), second.processDueGroups()]);
    const partial = await group(one.id);
    assert.equal(partial.status, 'partial');
    assert.deepEqual(calls[0].bcc.toSorted(), recipients.map(p => p.email).toSorted());
    assert.equal(calls.length, 1);
    assert.equal(partial.attempts.length, 1);
    assert.equal(partial.attempts[0].acceptedCount, 1);
    assert.equal(partial.attempts[0].targetCount, 2);
    assert.equal(partial.attempts[0].suppressedCount, 1);
    assert(partial.attempts[0].providerCallClosedAt && partial.attempts[0].envelopeId);
    assert.equal(await second.processDueGroups(), 0);
    assert.equal((await group(fixture.id)).attempts.length, 0);

    const scan = await readyScan(fixture);
    await db.mailJob.update({ where: { id: scan.id }, data: { deliveryMode: 'oci' } });
    const scanAttempt = await db.mailDeliveryAttempt.create({ data: { tenantId, mailJobId: scan.id } });
    assert.equal(await db.$executeRawUnsafe(CLAIM_DUE_MAIL_JOB_SQL, scanAttempt.id, scan.id, tenantId, false), 1);
    // Age and advance only synthetic timestamps to deterministically test the shared lock and query.
    const future = new Date(Date.now() + 5000);
    await db.bulkMailAttempt.update({ where: { id: partial.attempts[0].id }, data: { providerInvokedAt: future } });
    assert.equal((await new OciMailRateLimiter(db).reserve(tenantId, scan.id, scanAttempt.id,
      '<' + randomUUID() + '@example.invalid>')).admitted, false);
    await db.bulkMailAttempt.update({ where: { id: partial.attempts[0].id }, data: { providerInvokedAt: new Date(0) } });
    await db.mailDeliveryAttempt.update({ where: { id: scanAttempt.id },
      data: { rfcMessageId: '<' + randomUUID() + '@example.invalid>', providerInvokedAt: future } });
    const single = await batch([people[0]]);
    await first.processDueGroups();
    const waiting = await group(single);
    assert.equal(waiting.status, 'global_oci_queued');
    assert.equal(waiting.attempts.length, 0);
    assert.equal(waiting.scheduledAt.getTime(), future.getTime() + 50);
    await db.mailDeliveryAttempt.update({ where: { id: scanAttempt.id }, data: { providerInvokedAt: new Date(0) } });
    await db.bulkMailGroup.update({ where: { id: waiting.id }, data: { scheduledAt: new Date(0) } });
    submit = accepted;
    await reach(single, 'accepted');
    assert.deepEqual(calls.at(-1).bcc, [recipients[0].email]);
    // The same address in a second tenant remains under that tenant's scope.
    const otherBatch = await service.confirm(other.user, otherPreview.preview_id);
    await reach(otherBatch.id, 'accepted');
    assert.deepEqual(calls.at(-1).bcc, [recipients[0].email]);

    // The private envelope ceiling is two distinct addresses. Preserve the
    // production 50-address capacity and exercise a smaller partition on PG.
    const partitioned = await batch();
    await partitionAtSecondAddress(partitioned);
    const beforeGroups = calls.length;
    submit = async input => {
      assert.equal(await second.processDueGroups(), 0, 'later group must wait for the first receipt');
      return accepted(input);
    };
    await reach(partitioned, 'accepted', first, 1);
    assert.deepEqual(calls.slice(beforeGroups).map(call => call.bcc), recipients.map(p => [p.email]));

    const retry = await batch();
    submit = () => ({ status: 'temporary_rejection', errorCode: 'OCI_QUOTA_REJECTED', closed: true });
    const beforeRetry = calls.length;
    for (let i = 0; i < 4; i++) {
      for (let poll = 0; poll < 100 && calls.length === beforeRetry + i; poll++) {
        await first.processDueGroups();
        await delay(20);
      }
      assert.equal(calls.length, beforeRetry + i + 1);
      const row = await group(retry);
      assert.equal(row.attempts.length, i + 1);
      if (i < 3) {
        assert.equal(row.status, 'global_oci_queued');
        assert.equal(row.scheduledAt - row.attempts.at(-1).completedAt, [30000,120000,600000][i]);
        await db.bulkMailGroup.update({ where: { id: row.id }, data: { scheduledAt: new Date(0) } });
      } else assert.equal(row.status, 'failed');
    }
    assert.equal(new Set(calls.slice(beforeRetry).map(c => c.messageId)).size, 4);

    const lost = await batch();
    submit = () => { throw new Error('synthetic interruption'); };
    const unknown = await reach(lost, 'delivery_unknown');
    assert.equal(unknown.attempts[0].providerCallClosedAt, null);
    const countLost = calls.length;
    assert.equal(await second.processDueGroups(), 0);
    assert.equal(calls.length, countLost);
    const [safety] = await db.$queryRaw`SELECT bulk_mail_family_safe(${tenantId}::uuid, ${lost}::uuid, true) AS safe`;
    assert.equal(safety.safe, false);

    // The in-flight caller can still contribute its authoritative receipt after
    // another worker recorded unknown. Recovery and stop never invoke a second time.
    const late = await batch();
    const lateCalls = calls.length;
    submit = async input => {
      const pending = await group(late);
      await db.bulkMailGroup.update({ where: { id: pending.id }, data: { claimedAt: new Date(0) } });
      const stale = await reach(late, 'delivery_unknown', second);
      assert.equal(stale.attempts[0].providerCallClosedAt, null);
      return accepted(input);
    };
    const settledLate = await reach(late, 'accepted');
    assert.equal(calls.length, lateCalls + 1);
    assert.equal(settledLate.attempts.length, 1);
    assert(settledLate.attempts[0].providerCallClosedAt);

    // A lost settlement leaves the committed invocation as evidence. Recovery neither
    // closes it nor calls the provider again.
    const interrupted = await batch();
    submit = accepted;
    await db.$executeRawUnsafe(`CREATE TRIGGER synthetic_real_completion BEFORE UPDATE ON bulk_mail_attempts
      FOR EACH ROW WHEN (NEW.status = 'accepted') EXECUTE FUNCTION synthetic_fail_completion()`);
    await assert.rejects(() => reach(interrupted, 'accepted'));
    await db.$executeRawUnsafe('DROP TRIGGER synthetic_real_completion ON bulk_mail_attempts');
    const inFlight = await group(interrupted);
    assert.equal(inFlight.status, 'global_oci_processing');
    assert.equal(inFlight.attempts[0].status, 'invoked');
    await db.bulkMailGroup.update({ where: { id: inFlight.id }, data: { claimedAt: new Date(0) } });
    const countInterrupted = calls.length;
    const recovered = await reach(interrupted, 'delivery_unknown', second);
    assert.equal(recovered.attempts[0].providerCallClosedAt, null);
    assert(Object.values(recovered.attempts[0].results.targets).every(s => s === 'delivery_unknown'));
    assert.equal(calls.length, countInterrupted);

    const canceled = await batch();
    await service.stop(user, canceled);
    assert.equal((await group(canceled)).status, 'canceled');
    const legacy = await batch();
    const oldGroup = await group(legacy);
    await db.bulkMailGroup.update({ where: { id: oldGroup.id }, data: { status: 'oci_queued' } });
    assert.equal((await reach(legacy, 'stopped')).attempts.length, 0);
    const oldInFlight = await batch([people[0]]);
    const legacyGroup = await group(oldInFlight);
    const oldAttempt = randomUUID();
    await db.bulkMailGroup.update({ where: { id: legacyGroup.id }, data: { status: 'oci_processing', claimedAt: new Date() } });
    await db.bulkMailAttempt.create({ data: { id: oldAttempt, tenantId, groupId: legacyGroup.id, targetCount: 1,
      status: 'invoked', providerInvokedAt: new Date(), rfcMessageId: '<' + oldAttempt + '@example.invalid>' } });
    assert.equal(await first.processDueGroups(), 0);
    await db.bulkMailGroup.update({ where: { id: legacyGroup.id }, data: { claimedAt: new Date(0) } });
    const legacyUnknown = await reach(oldInFlight, 'delivery_unknown');
    assert.equal(legacyUnknown.attempts[0].id, oldAttempt);
    assert.equal(legacyUnknown.attempts[0].providerCallClosedAt, null);
    const retired = await batch();
    process.env.MAIL_PROVIDER = 'mock';
    process.env.REAL_MAIL_SEND_ENABLED = 'false';
    assert.equal((await reach(retired, 'stopped')).attempts.length, 0);
    Object.assign(process.env, env);
    assert.equal(await second.processDueGroups(), 0);
    const legacyMissingConsent = await batch([people[0]]);
    await db.bulkMailBatch.update({ where: { id: legacyMissingConsent, tenantId },
      data: { requiresLegacyConsent: true } });
    assert.equal((await reach(legacyMissingConsent, 'stopped')).attempts.length, 0);
    const optedOut = await batch();
    await partitionAtSecondAddress(optedOut);
    submit = async input => {
      // Invocation was committed; withdraw the address in that group before its receipt.
      await otherDb.bulkMailOptOut.create({ data: { tenantId, email: ' ' + recipients[0].email.toLowerCase() + ' ' } });
      return accepted(input);
    };
    assert.equal((await reach(optedOut, 'accepted')).attempts[0].acceptedCount, 1);
    assert.equal((await reach(optedOut, 'stopped', second, 1)).attempts.length, 0);
    assert.equal(calls.length, countInterrupted + 1);
    assert.deepEqual(calls.at(-1).bcc, [recipients[0].email]);
    submit = accepted;
    const independentPreview = await service.preview(other.user, draft(other.people));
    const independentBatch = await service.confirm(other.user, independentPreview.preview_id);
    assert.equal((await reach(independentBatch.id, 'accepted')).attempts[0].acceptedCount, 1);
    assert.deepEqual(calls.at(-1).bcc, [recipients[0].email]);
    await db.bulkMailOptOut.deleteMany({ where: { tenantId } });
    assert.equal(await first.processDueGroups(), 0);
    const changed = await batch([people[0]]);
    await db.personMapping.update({ where: { id: people[0].id }, data: { email: recipients[0].email.toLowerCase() } });
    assert.equal((await reach(changed, 'stopped')).attempts.length, 0);
    assert.equal(calls.length, countInterrupted + 2);
    const unicodePerson = outside.people[0];
    const exact = '\u0130@example.invalid';
    const legacyFold = 'i\u0307@example.invalid';
    await db.personMapping.update({ where: { id: unicodePerson.id, tenantId: outside.tenantId }, data: { email: exact } });
    unicodePerson.email = exact;
    const envelopes = [];
    let rejectNext = true;
    submit = (input, config) => submitOciBulkWithTransport(config, input, { async send(request) {
      const details = JSON.parse(request.body);
      envelopes.push(details);
      if (rejectNext) {
        rejectNext = false;
        return Response.json({ code: 'Rejected' }, { status: 429 });
      }
      return Response.json({ messageId: details.messageId, envelopeId: randomUUID(), suppressedRecipients: [] },
        { headers: { 'opc-request-id': randomUUID() } });
    } });
    async function waitForRejection(id) {
      for (let poll = 0; poll < 150; poll++) {
        await first.processDueGroups();
        const row = await group(id);
        if (row.attempts.length) {
          assert.equal(row.attempts[0].status, 'temporary_rejection');
          return row;
        }
        await delay(20);
      }
      assert.fail('Expected first OCI request to reach the in-memory transport');
    }
    const independent = await service.preview(outside.user, { ...draft(outside.people), subject: '来週の予定' });
    const confirmed = await service.confirm(outside.user, independent.preview_id);
    const countBefore = calls.length;
    const rejected = await waitForRejection(confirmed.id);
    await db.bulkMailGroup.update({ where: { id: rejected.id }, data: { scheduledAt: new Date(0) } });
    assert.equal((await reach(confirmed.id, 'accepted', second)).attempts.length, 2);
    assert.equal(calls.length, countBefore + 2);
    assert.equal(envelopes.length, 2);
    assert.notEqual(envelopes[0].messageId, envelopes[1].messageId);
    for (const wire of envelopes) {
      assert.deepEqual(Object.keys(wire.recipients), ['bcc']);
      assert.deepEqual(wire.recipients.bcc.map(r => r.email).toSorted(), outside.people.map(p => p.email).toSorted());
      assert.equal(wire.subject, independent.subject);
      assert.equal(wire.bodyText, independent.body);
    }
    const unicodeDraft = draft([unicodePerson]);
    const previewUnicode = () => service.preview(outside.user, unicodeDraft);
    const confirmUnicode = token => service.confirm(outside.user, token);
    for (const email of [exact, legacyFold]) {
      const pending = await previewUnicode();
      const data = { tenantId: outside.tenantId, email };
      await db.bulkMailOptOut.create({ data });
      const { locations } = await service.recipients(outside.user);
      assert.equal(locations.flatMap(l => l.people).find(p => p.id === unicodePerson.id).eligibility, 'opted_out');
      const changedSelection = e => e.getStatus() === 409 && e.getResponse().code === 'BULK_SELECTION_CHANGED';
      await assert.rejects(previewUnicode, changedSelection);
      await assert.rejects(() => confirmUnicode(pending.preview_id), changedSelection);
      await db.bulkMailOptOut.deleteMany({ where: data });
    }
    // A short-lived opt-out written in the historical JS spelling must latch both
    // an untouched group and a group already awaiting its first transport retry.
    const waitingRetry = await confirmUnicode((await previewUnicode()).preview_id);
    rejectNext = true;
    const rejectedUnicode = await waitForRejection(waitingRetry.id);
    assert.deepEqual(envelopes.at(-1).recipients.bcc.map(row => row.email), [exact]);
    const fresh = await confirmUnicode((await previewUnicode()).preview_id);
    const beforeWithdrawal = envelopes.length;
    const callsBeforeWithdrawal = calls.length;
    const foldedOptOut = { tenantId: outside.tenantId, email: legacyFold };
    await db.bulkMailOptOut.create({ data: foldedOptOut });
    await db.bulkMailOptOut.deleteMany({ where: foldedOptOut });
    await db.bulkMailGroup.update({ where: { id: rejectedUnicode.id }, data: { scheduledAt: new Date(0) } });
    assert.equal((await reach(fresh.id, 'stopped')).attempts.length, 0);
    assert.equal((await reach(waitingRetry.id, 'stopped')).attempts.length, 1);
    assert.equal(calls.length, callsBeforeWithdrawal);
    assert.equal(envelopes.length, beforeWithdrawal);
    console.log('Unicode OCI snapshot kept its exact Bcc; original and historical opt-out spellings blocked preview and confirmation. Removing the opt-out left first claim and retry stopped.');
    console.log('Global provider on private PG16: first claim and retry without consent rows, tenant-scoped in-flight opt-out, partial/single Bcc, pacing, retry cap, unknown/recovery and exact-address checks passed with injected provider.');
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}
