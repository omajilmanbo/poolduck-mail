// Exercises the pinned SDK's data models offline. No client or credentials are created.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { SubmitEmailDetails } = require('oci-emaildataplane/lib/model/submit-email-details');
const { EmailSubmittedResponse } = require('oci-emaildataplane/lib/model/email-submitted-response');

const mailbox = () => ({ email: randomUUID() + '@example.invalid' });

test('serializes one Bcc group without adding visible recipients', () => {
  const bcc = [mailbox(), mailbox()];
  const wire = JSON.parse(JSON.stringify(SubmitEmailDetails.getJsonObj({
    recipients: { bcc },
    subject: '[POOLDUCK TEST] Schedule',
    bodyText: 'Fictional opening hours',
  })));
  assert.deepEqual(wire.recipients, { bcc });
  assert.equal(wire.headerFields, undefined);
});

test('serializes additional recipient fields if supplied by the caller', () => {
  const recipients = { to: [mailbox()], cc: [mailbox()], bcc: [mailbox()] };
  const details = SubmitEmailDetails.getJsonObj({ recipients });
  assert.deepEqual(details.recipients, recipients);
});

test('deserializes a group receipt with identifiers and a suppression subset', () => {
  const addresses = [mailbox(), mailbox()];
  const fields = { messageId: randomUUID(), envelopeId: randomUUID() };
  for (const suppressedRecipients of [[], addresses.slice(0, 1), addresses]) {
    const receipt = EmailSubmittedResponse.getDeserializedJsonObj({ ...fields, suppressedRecipients });
    assert.deepEqual(receipt, { ...fields, suppressedRecipients });
    assert.equal(receipt.acceptedRecipients, undefined);
  }
});

test('preserves missing or contradictory proof for the application to classify', () => {
  const absent = EmailSubmittedResponse.getDeserializedJsonObj({ envelopeId: randomUUID() });
  assert.equal(absent.messageId, undefined);
  assert.equal(absent.suppressedRecipients, undefined);
  const repeated = mailbox();
  const duplicates = EmailSubmittedResponse.getDeserializedJsonObj({ suppressedRecipients: [repeated, repeated] });
  assert.deepEqual(duplicates.suppressedRecipients, [repeated, repeated]);
});
