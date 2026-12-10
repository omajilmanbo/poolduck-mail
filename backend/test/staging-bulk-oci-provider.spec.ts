import { EmailDPClient } from 'oci-emaildataplane';
import { randomUUID } from 'node:crypto';
import { HttpClient, HttpRequest } from 'oci-common';
import { parseMailProviderConfig } from '../src/mail-jobs/mail-provider.config';
import { submitOciBulkWithTransport } from '../src/bulk-mail/oci-bulk-mail.provider';

const mailbox = () => randomUUID() + '@example.invalid';
const bcc = [mailbox(), mailbox()];
const selected = parseMailProviderConfig({
  APP_ENV: 'staging', MAIL_PROVIDER: 'oci_email_delivery_https', REAL_MAIL_SEND_ENABLED: 'true',
  STAGING_MAIL_TEST_RECIPIENTS: JSON.stringify(bcc),
  STAGING_MAIL_MAX_MESSAGE_BYTES: '100000', OCI_EMAIL_REGION: 'ap-tokyo-1',
  OCI_EMAIL_SENDER_COMPARTMENT_ID: 'ocid1.compartment.oc1..synthetic',
  OCI_EMAIL_FROM_ADDRESS: mailbox(), OCI_EMAIL_MESSAGE_ID_DOMAIN: 'example.invalid',
});
if (selected.kind !== 'oci_email_delivery_https') throw new Error('Expected OCI fixture');
const config = selected;
const attemptId = randomUUID();
const messageId = '<' + attemptId + '@example.invalid>';
const input = { attemptId, messageId, subject: '[POOLDUCK TEST] Fictional schedule', body: 'Synthetic data', bcc };
const accepted = () => Response.json({ messageId, envelopeId: 'envelope-1', suppressedRecipients: [{email: bcc[1]}] },
  { headers: { 'opc-request-id': 'safe-1' } });

describe('Staging bulk SubmitEmail with a local transport stub', () => {
  it('blocks an extra Cc introduced during SDK serialization', async () => {
    const original = EmailDPClient.prototype.submitEmail;
    const spy = jest.spyOn(EmailDPClient.prototype, 'submitEmail').mockImplementation(function (this: EmailDPClient, request) {
      request.submitEmailDetails.recipients.cc = [{ email: 'unexpected@example.invalid' }];
      return original.call(this, request);
    });
    const send = jest.fn();
    try {
      await expect(submitOciBulkWithTransport(config, input, { send })).resolves.toMatchObject({ status: 'not_submitted' });
      expect(send).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
  it('submits the two original Bcc targets once and reconciles a partial receipt', async () => {
    const send = jest.fn<Promise<Response>, [HttpRequest]>(async () => accepted());
    const outcome = await submitOciBulkWithTransport(config, input, { send });
    expect(outcome).toMatchObject({ status: 'partial', targetStates: ['accepted','suppressed'] });
    expect(send).toHaveBeenCalledTimes(1);
    const req = send.mock.calls[0][0];
    expect(req.method).toBe('POST');
    expect(JSON.parse(req.body)).toEqual({ messageId, sender: { senderAddress: { email: config.fromAddress },
      compartmentId: config.senderCompartmentId }, recipients: { bcc: bcc.map(email => ({email})) },
      subject: input.subject, bodyText: input.body });
  });
  it.each([{ bcc: [] }, { bcc: [bcc[0], bcc[0]] }, { bcc: [...bcc, mailbox()] },
    { bcc: [bcc[0].toUpperCase()] }, { subject: 'Other' }, { subject: input.subject + '\nheader' },
    { messageId: '<wrong@example.invalid>' }])('rejects a mismatched group before transport', async override => {
    const send = jest.fn();
    expect(await submitOciBulkWithTransport(config, { ...input, ...override }, { send }))
      .toMatchObject({ status: 'not_submitted' });
    expect(send).not.toHaveBeenCalled();
  });
  it('refuses oversized messages before transport', async () => {
    const send = jest.fn();
    expect(await submitOciBulkWithTransport({ ...config, egress: { ...config.egress, maxMessageBytes: 32 } }, input, { send }))
      .toMatchObject({ status: 'not_submitted' });
    expect(send).not.toHaveBeenCalled();
  });
  it('does not transport a claimed group after a global mode or egress policy change', async () => {
    const send = jest.fn();
    expect(await submitOciBulkWithTransport(config, input, { send }, () => false))
      .toMatchObject({ status: 'not_submitted' });
    expect(send).not.toHaveBeenCalled();
  });
  it.each([[429, 'temporary_rejection'], [403, 'permanent_rejection'], [500, 'delivery_unknown']] as const)(
    'never retries HTTP %d or logs the rejected message', async (status, expected) => {
      const privateText = mailbox();
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const send = jest.fn(async () => Response.json({ code: 'Rejected', message: privateText }, { status }));
      try {
        const result = await submitOciBulkWithTransport(config, input, { send });
        expect(result.status).toBe(expected);
        expect(send).toHaveBeenCalledTimes(1);
        expect(JSON.stringify([result, warn.mock.calls])).not.toContain(privateText);
      } finally { warn.mockRestore(); }
    });
  it('marks a lost reply unknown and preserves a single HTTP attempt', async () => {
    const send = jest.fn(async () => { throw new Error('lost reply'); });
    const result = await submitOciBulkWithTransport(config, input, { send } as HttpClient);
    expect(result).toMatchObject({ status: 'delivery_unknown', closed: false });
    expect(send).toHaveBeenCalledTimes(1);
  });
});
