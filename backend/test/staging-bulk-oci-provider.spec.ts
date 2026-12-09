import { randomUUID } from 'node:crypto';
import { HttpClient, HttpRequest } from 'oci-common';
import { readStagingBulkConfig } from '../src/bulk-mail/staging-bulk-config';
import { submitStagingBulkWithTransport } from '../src/bulk-mail/staging-bulk-oci.provider';

const mailbox = () => randomUUID() + '@example.invalid';
const bcc = [mailbox(), mailbox()];
const config = readStagingBulkConfig({
  APP_ENV: 'staging', MAIL_PROVIDER: 'mock', REAL_MAIL_SEND_ENABLED: 'false', STAGING_BULK_OCI_ENABLED: 'true',
  STAGING_BULK_OCI_SCOPE: JSON.stringify({ tenantId: randomUUID(), actorId: randomUUID(), locationId: randomUUID(),
    recipients: bcc.map(email => ({ personId: randomUUID(), email })) }),
  STAGING_BULK_OCI_MAX_MESSAGE_BYTES: '100000', OCI_EMAIL_REGION: 'ap-tokyo-1',
  OCI_EMAIL_SENDER_COMPARTMENT_ID: 'ocid1.compartment.oc1..synthetic',
  OCI_EMAIL_FROM_ADDRESS: mailbox(), OCI_EMAIL_MESSAGE_ID_DOMAIN: 'example.invalid',
})!;
const attemptId = randomUUID();
const messageId = '<' + attemptId + '@example.invalid>';
const input = { attemptId, messageId, subject: '[POOLDUCK TEST] Fictional schedule', body: 'Synthetic data', bcc };
const accepted = () => Response.json({ messageId, envelopeId: 'envelope-1', suppressedRecipients: [{email: bcc[1]}] },
  { headers: { 'opc-request-id': 'safe-1' } });

describe('Staging bulk SubmitEmail with a local transport stub', () => {
  it('submits the two original Bcc targets once and reconciles a partial receipt', async () => {
    const send = jest.fn<Promise<Response>, [HttpRequest]>(async () => accepted());
    const outcome = await submitStagingBulkWithTransport(config, input, { send });
    expect(outcome).toMatchObject({ status: 'partial', targetStates: ['accepted','suppressed'] });
    expect(send).toHaveBeenCalledTimes(1);
    const req = send.mock.calls[0][0];
    expect(req.method).toBe('POST');
    expect(JSON.parse(req.body)).toEqual({ messageId, sender: { senderAddress: { email: config.oci.fromAddress },
      compartmentId: config.oci.senderCompartmentId }, recipients: { bcc: bcc.map(email => ({email})) },
      subject: input.subject, bodyText: input.body });
  });
  it.each([{ bcc: [] }, { bcc: [bcc[0], bcc[0]] }, { bcc: [...bcc, mailbox()] },
    { bcc: [bcc[0].toUpperCase()] }, { subject: 'Other' }, { subject: input.subject + '\nheader' },
    { messageId: '<wrong@example.invalid>' }])('rejects a mismatched group before transport', async override => {
    const send = jest.fn();
    expect(await submitStagingBulkWithTransport(config, { ...input, ...override }, { send }))
      .toMatchObject({ status: 'not_submitted' });
    expect(send).not.toHaveBeenCalled();
  });
  it('refuses oversized messages before transport', async () => {
    const send = jest.fn();
    expect(await submitStagingBulkWithTransport({ ...config, maxMessageBytes: 32 }, input, { send }))
      .toMatchObject({ status: 'not_submitted' });
    expect(send).not.toHaveBeenCalled();
  });
  it.each([[429, 'temporary_rejection'], [403, 'permanent_rejection'], [500, 'delivery_unknown']] as const)(
    'never retries HTTP %d or logs the rejected message', async (status, expected) => {
      const privateText = mailbox();
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const send = jest.fn(async () => Response.json({ code: 'Rejected', message: privateText }, { status }));
      try {
        const result = await submitStagingBulkWithTransport(config, input, { send });
        expect(result.status).toBe(expected);
        expect(send).toHaveBeenCalledTimes(1);
        expect(JSON.stringify([result, warn.mock.calls])).not.toContain(privateText);
      } finally { warn.mockRestore(); }
    });
  it('marks a lost reply unknown and preserves a single HTTP attempt', async () => {
    const send = jest.fn(async () => { throw new Error('lost reply'); });
    const result = await submitStagingBulkWithTransport(config, input, { send } as HttpClient);
    expect(result).toMatchObject({ status: 'delivery_unknown', closed: false });
    expect(send).toHaveBeenCalledTimes(1);
  });
});
