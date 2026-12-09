import { randomUUID } from 'node:crypto';
import { reconcileOciBulkReceipt } from '../src/bulk-mail/oci-bulk-receipt';

const mailbox = () => randomUUID() + '@example.invalid';
const bcc = [mailbox(), mailbox()];
const messageId = '<' + mailbox() + '>';
const envelopeId = randomUUID();
const opcRequestId = randomUUID();
const receipt = { messageId, envelopeId, suppressedRecipients: [] as { email: string }[] };

function response(overrides: Record<string, unknown> = {}) {
  return { opcRequestId, emailSubmittedResponse: { ...receipt, ...overrides } };
}

describe('group receipts for an already submitted OCI Bcc request', () => {
  it('attributes a complete submission to the stored attempt and target order', () => {
    expect(reconcileOciBulkReceipt(messageId, bcc, response())).toEqual({
      status: 'accepted', targetStates: ['accepted', 'accepted'],
      providerMessageId: messageId, envelopeId, opcRequestId,
    });
  });

  it('matches the same RFC Message-ID with or without its header delimiters', () => {
    const providerMessageId = messageId.slice(1, -1);
    expect(reconcileOciBulkReceipt(messageId, [bcc[0]], response({ messageId: providerMessageId })))
      .toMatchObject({ status: 'accepted', providerMessageId, targetStates: ['accepted'] });
  });

  it('attributes suppression to its exact target', () => {
    const result = reconcileOciBulkReceipt(messageId, bcc, response({ suppressedRecipients: [{ email: bcc[1] }] }));
    expect(result).toMatchObject({ status: 'partial', targetStates: ['accepted', 'suppressed'] });
    expect(JSON.stringify(result)).not.toContain(bcc[1]);
  });

  it('recognizes full suppression regardless of response order', () => {
    const suppressedRecipients = [...bcc].reverse().map(email => ({ email }));
    expect(reconcileOciBulkReceipt(messageId, bcc, response({ suppressedRecipients })))
      .toMatchObject({ status: 'suppressed', targetStates: ['suppressed', 'suppressed'] });
  });

  it.each([
    undefined, {}, { opcRequestId }, { emailSubmittedResponse: receipt },
    { opcRequestId: 'malformed\n', emailSubmittedResponse: receipt },
    response({ messageId: '<' + mailbox() + '>' }), response({ envelopeId: '' }),
    response({ suppressedRecipients: null }), response({ suppressedRecipients: [{}] }),
    response({ suppressedRecipients: [{ email: mailbox() }] }),
    response({ suppressedRecipients: [{ email: bcc[0] }, { email: bcc[0] }] }),
  ])('returns only an unknown result when the proof is incomplete or contradictory', wire => {
    expect(reconcileOciBulkReceipt(messageId, bcc, wire)).toEqual({ status: 'delivery_unknown' });
  });

  it.each([{ targets: [] }, { targets: [bcc[0], bcc[0]] }])('requires a nonempty deduplicated submitted group', ({ targets }) => {
    expect(reconcileOciBulkReceipt(messageId, targets, response())).toEqual({ status: 'delivery_unknown' });
  });
});
