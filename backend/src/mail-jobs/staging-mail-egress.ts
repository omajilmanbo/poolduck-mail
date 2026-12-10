import { isEmail } from 'class-validator';

export type StagingMailEgress = { recipients: readonly string[]; maxMessageBytes: number };
type Envelope = { to: string[]; cc: string[]; bcc: string[]; subject: string; body: string };

export function readStagingMailEgress(env: NodeJS.ProcessEnv): StagingMailEgress {
  let recipients: unknown;
  try { recipients = JSON.parse(env.STAGING_MAIL_TEST_RECIPIENTS ?? ''); }
  catch { throw new Error('STAGING_TEST_RECIPIENTS_INVALID'); }
  if (!Array.isArray(recipients) || recipients.length !== 2 || recipients.some(
    email => typeof email !== 'string' || !isEmail(email, { allow_utf8_local_part: false }) || /[\s*<>,;:"\\]/u.test(email),
  ) || recipients[0].toLowerCase() === recipients[1].toLowerCase()) throw new Error('STAGING_TEST_RECIPIENTS_INVALID');
  const maxMessageBytes = Number(env.STAGING_MAIL_MAX_MESSAGE_BYTES);
  if (!Number.isSafeInteger(maxMessageBytes) || maxMessageBytes < 1) throw new Error('STAGING_MAIL_SIZE_INVALID');
  return { recipients: Object.freeze([...recipients]), maxMessageBytes };
}

export function assertStagingMailEnvelope(policy: StagingMailEgress, envelope: Envelope, kind: 'scan' | 'bulk'): void {
  const { to, cc, bcc, subject, body } = envelope;
  const addresses = kind === 'scan' ? to : bcc;
  const shapeOk = kind === 'scan' ? to.length === 1 && !bcc.length : !to.length && bcc.length > 0;
  if (!shapeOk || cc.length || new Set(addresses).size !== addresses.length
    || !addresses.every(email => policy.recipients.includes(email))
    || !subject.includes('[POOLDUCK TEST]') || (kind === 'bulk' && !subject.startsWith('[POOLDUCK TEST]'))
    || subject.includes('\0') || /[\r\n\u2028\u2029]/u.test(subject) || !body.trim()) {
    throw new Error('STAGING_MAIL_EGRESS_DENIED');
  }
}
