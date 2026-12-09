import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { StagingBulkMailProcessor } from '../dist/bulk-mail/staging-bulk-processor.service.js';
import { stagingBulkScopeKey } from '../dist/bulk-mail/staging-bulk-config.js';
import { OciMailRateLimiter } from '../dist/mail-jobs/oci-mail-rate-limiter.js';

// Called only by the local disposable PG16 fixture. Workers receive this fake
// provider directly; no Nest application, OCI client or instance identity is constructed.
export async function exerciseStagingBulkDispatch(db, otherDb, service, makeFixture, readyScan) {
  const fixture = await makeFixture(2);
  const other = await makeFixture(1);
  const { tenantId, actorId, locationId, people, user } = fixture;
  const oldPreview = await service.preview(user, {
    person_ids: [people[0].id], subject: 'Mock draft', body: 'Synthetic',
  });
  const recipients = people.map(p => ({ personId: p.id, email: p.email }));
  recipients[0].email = recipients[0].email.toUpperCase();
  await db.personMapping.update({ where: { id: people[0].id }, data: { email: recipients[0].email } });
  const scope = { tenantId, actorId, locationId, recipients };
  const marker = stagingBulkScopeKey(scope) + ':' + randomUUID();
  // Fixture starts with unowned mock permissions. Only this isolated data is replaced.
  await db.bulkMailConsent.deleteMany({ where: { tenantId } });
  await db.bulkMailConsent.createMany({ data: recipients.map(p => ({
    tenantId, locationId, personId: p.personId, email: p.email.toLowerCase(), stagingGrantKey: marker,
  })) });
  const env = { APP_ENV: 'staging', NODE_ENV: 'development', CI: 'false', STAGING_BULK_OCI_ENABLED: 'true',
    MAIL_PROVIDER: 'mock', REAL_MAIL_SEND_ENABLED: 'false',
    STAGING_BULK_OCI_SCOPE: JSON.stringify(scope), STAGING_BULK_OCI_MAX_MESSAGE_BYTES: '200000',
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
  const fake = { async submit(_config, input) {
    const attempt = await otherDb.bulkMailAttempt.findUniqueOrThrow({ where: { id: input.attemptId } });
    assert.equal(attempt.status, 'invoked');
    assert.equal(attempt.rfcMessageId, input.messageId);
    assert.equal(attempt.quotaReservedAt, null);
    assert(attempt.providerInvokedAt && !attempt.completedAt && !attempt.providerCallClosedAt);
    assert.equal(Object.keys(attempt.results.targets).length, input.bcc.length);
    calls.push(input);
    return submit(input);
  } };
  const first = new StagingBulkMailProcessor(db, fake);
  const second = new StagingBulkMailProcessor(otherDb, fake);
  async function group(id) {
    return db.bulkMailGroup.findFirstOrThrow({ where: { batchId: id }, include: {
      attempts: { orderBy: { createdAt: 'asc' } },
    } });
  }
  const draft = (selected = people) => ({ person_ids: selected.map(p => p.id),
    subject: '[POOLDUCK TEST] Synthetic group', body: 'Fictional content.' });
  const newPreview = async selected => {
    const p = await service.preview(user, draft(selected));
    assert.equal(p.delivery_mode, 'staging_oci');
    return p.preview_id;
  };
  const confirm = token => service.confirm(user, token, 'staging_oci');
  const batch = async selected => (await confirm(await newPreview(selected))).id;
  async function reach(id, status, worker = first) {
    for (let i = 0; i < 150; i++) {
      await worker.processDueGroups();
      const row = await group(id);
      if (row.status === status) return row;
      await delay(20);
    }
    assert.fail('Expected group status ' + status);
  }
  Object.assign(process.env, env);
  try {
    await assert.rejects(() => service.confirm(user, oldPreview.preview_id));
    const mockPreview = await service.preview(other.user, draft(other.people));
    assert.equal(mockPreview.delivery_mode, 'mock');
    await assert.rejects(() => service.preview(user, draft(other.people)));
    await assert.rejects(() => service.preview(user, { ...draft(), subject: 'Missing prefix' }));
    const preview = await newPreview();
    // Change only the scan selector. This fixture contains injected providers only.
    process.env.MAIL_PROVIDER = 'oci_email_delivery_https';
    process.env.REAL_MAIL_SEND_ENABLED = 'true';
    assert((await service.recipients(other.user)).locations.length > 0);
    await assert.rejects(() => service.confirm(other.user, mockPreview.preview_id, 'mock'));
    await assert.rejects(() => service.preview(other.user, draft(other.people)),
      e => e.getResponse().code === 'BULK_DELIVERY_UNAVAILABLE');
    await assert.rejects(() => service.confirm(user, preview, 'mock'));
    const [one, duplicate] = await Promise.all([confirm(preview), confirm(preview)]);
    assert.deepEqual(one, duplicate);
    assert.equal((await group(one.id)).attempts.length, 0);
    assert.equal((await group(one.id)).status, 'oci_queued');
    // The previous application's worker only knew these two runnable statuses.
    assert.equal(await db.bulkMailGroup.count({ where: { batchId: one.id, status: { in: ['queued', 'processing'] } } }), 0);
    submit = input => ({ ...accepted(input), status: 'partial', targetStates: ['accepted', 'suppressed'] });
    await Promise.all([first.processDueGroups(), second.processDueGroups()]);
    const partial = await group(one.id);
    assert.equal(partial.status, 'partial');
    assert.deepEqual(calls[0].bcc.toSorted(), recipients.map(p => p.email).toSorted());
    assert.equal(calls.length, 1);
    assert.equal(partial.attempts.length, 1);
    assert.equal(partial.attempts[0].acceptedCount, 1);
    assert.equal(partial.attempts[0].suppressedCount, 1);
    assert(partial.attempts[0].providerCallClosedAt && partial.attempts[0].envelopeId);
    assert.equal(await second.processDueGroups(), 0);
    assert.equal((await group(fixture.id)).attempts.length, 0);

    const scan = await readyScan(fixture);
    const scanAttempt = await db.mailDeliveryAttempt.create({ data: { tenantId, mailJobId: scan.id } });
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
    assert.equal(waiting.status, 'oci_queued');
    assert.equal(waiting.attempts.length, 0);
    assert.equal(waiting.scheduledAt.getTime(), future.getTime() + 50);
    await db.mailDeliveryAttempt.update({ where: { id: scanAttempt.id }, data: { providerInvokedAt: new Date(0) } });
    await db.bulkMailGroup.update({ where: { id: waiting.id }, data: { scheduledAt: new Date(0) } });
    submit = accepted;
    await reach(single, 'accepted');
    assert.deepEqual(calls.at(-1).bcc, [recipients[0].email]);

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
        assert.equal(row.status, 'oci_queued');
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
    assert.equal(inFlight.status, 'oci_processing');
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
    const retired = await batch();
    process.env.STAGING_BULK_OCI_ENABLED = 'false';
    assert.equal((await reach(retired, 'stopped')).attempts.length, 0);
    process.env.STAGING_BULK_OCI_ENABLED = 'true';
    assert.equal(await second.processDueGroups(), 0);
    const rotated = await batch([people[0]]);
    const newMarker = stagingBulkScopeKey(scope) + ':' + randomUUID();
    await db.bulkMailConsent.updateMany({ where: { tenantId }, data: { stagingGrantKey: newMarker } });
    assert.equal((await reach(rotated, 'stopped')).attempts.length, 0);
    const optedOut = await batch();
    await db.bulkMailOptOut.create({ data: { tenantId, email: ' ' + recipients[0].email + ' ' } });
    // Removing the opt-out later cannot release the already confirmed group.
    await db.bulkMailOptOut.deleteMany({ where: { tenantId } });
    assert.equal((await reach(optedOut, 'stopped')).attempts.length, 0);
    const changed = await batch([people[0]]);
    await db.personMapping.update({ where: { id: people[0].id }, data: { email: recipients[0].email.toLowerCase() } });
    assert.equal((await reach(changed, 'stopped')).attempts.length, 0);
    assert.equal(calls.length, countInterrupted);
    console.log('Staging route on private PG16: signed confirmation, partial and single Bcc, shared OCI pacing, retry cap, unknown/recovery, stop, grant rotation, opt-out and exact-address checks passed with injected provider.');
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}
