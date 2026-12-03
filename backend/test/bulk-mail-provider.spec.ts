import { isBulkMailMockEnabled } from '../src/bulk-mail/bulk-mail-mode';
import { parseMailProviderConfig } from '../src/mail-jobs/mail-provider.config';
import {
  classifyMockBulkReceipt, MockBulkMailProvider, MockBulkSubmission,
} from '../src/bulk-mail/mock-bulk-mail.provider';

describe('bulk mail mock boundary', () => {
  const originalMockResult = process.env.MAIL_MOCK_SEND_RESULT;
  beforeEach(() => { process.env.MAIL_MOCK_SEND_RESULT = 'success'; });
  afterEach(() => {
    if (originalMockResult === undefined) delete process.env.MAIL_MOCK_SEND_RESULT;
    else process.env.MAIL_MOCK_SEND_RESULT = originalMockResult;
  });
  const safe = { APP_ENV: 'test', MAIL_PROVIDER: 'mock', REAL_MAIL_SEND_ENABLED: 'false' };
  it.each(['test', 'local', 'ci', 'staging'])('admits explicit %s mock mode', APP_ENV => {
    expect(isBulkMailMockEnabled({ ...safe, APP_ENV })).toBe(true);
  });
  it.each([
    { APP_ENV: undefined }, { APP_ENV: 'unknown' }, { APP_ENV: 'production' },
    { MAIL_PROVIDER: 'oci_email_delivery_https' }, { MAIL_PROVIDER: 'unknown' },
    { REAL_MAIL_SEND_ENABLED: 'true' }, { REAL_MAIL_SEND_ENABLED: 'invalid' },
  ])('refuses unsafe configuration %j', override => {
    expect(isBulkMailMockEnabled({ ...safe, ...override })).toBe(false);
  });

  it('follows the default staging provider when its configuration is omitted', () => {
    expect(parseMailProviderConfig({ APP_ENV: 'staging' })).toEqual({ kind: 'mock' });
    expect(isBulkMailMockEnabled({ APP_ENV: 'staging' })).toBe(true);
  });
  it.each([
    { MAIL_PROVIDER: 'oci_email_delivery_https', REAL_MAIL_SEND_ENABLED: 'true' },
    { MAIL_PROVIDER: 'oci_email_delivery_https', REAL_MAIL_SEND_ENABLED: 'false' },
    { MAIL_PROVIDER: 'mock', REAL_MAIL_SEND_ENABLED: 'true' },
    { MAIL_PROVIDER: '', REAL_MAIL_SEND_ENABLED: 'false' },
    { MAIL_PROVIDER: 'mock', REAL_MAIL_SEND_ENABLED: '' },
  ])('disables staging bulk mail for %j', overrides => {
    expect(isBulkMailMockEnabled({ APP_ENV: 'staging', ...overrides })).toBe(false);
  });

  const input: MockBulkSubmission = {
    attemptId: 'attempt-1', messageId: '<attempt-1@mock.invalid>',
    subject: 'Synthetic subject', body: 'Synthetic body',
    bcc: ['one@example.invalid', 'two@example.invalid'],
  };
  const receipt = {
    kind: 'accepted' as const, messageId: input.messageId,
    accepted: [input.bcc[0]], suppressed: [input.bcc[1]],
  };
  it('accepts the default mock and reconciles a complete partial suppression', () => {
    expect(classifyMockBulkReceipt(input, new MockBulkMailProvider().submit(input))).toBe('accepted');
    expect(classifyMockBulkReceipt(input, receipt)).toBe('partial');
    expect(classifyMockBulkReceipt(input, { ...receipt, accepted: [], suppressed: input.bcc })).toBe('suppressed');
  });
  it.each([
    undefined, { ...receipt, messageId: 'other-attempt' }, { ...receipt, accepted: [] },
    { ...receipt, suppressed: [input.bcc[0]] }, { ...receipt, accepted: ['other@example.invalid'] },
    { ...receipt, accepted: [42] }, { ...receipt, suppressed: null },
    { kind: 'rejected', messageId: input.messageId, code: '429' },
  ])('keeps an uncorrelated, incomplete or contradictory receipt unknown', result => {
    expect(classifyMockBulkReceipt(input, result)).toBe('delivery_unknown');
  });
  it('requires a correlated and explicitly unaccepted group for retry', () => {
    const rejection = {
      kind: 'rejected', messageId: input.messageId, code: '429', accepted: [], suppressed: [],
    };
    expect(classifyMockBulkReceipt(input, rejection)).toBe('temporary_rejection');
    expect(classifyMockBulkReceipt(input, { ...rejection, code: 'permanent' })).toBe('permanent_rejection');
    expect(classifyMockBulkReceipt(input, { ...rejection, accepted: [input.bcc[0]] })).toBe('delivery_unknown');
    expect(classifyMockBulkReceipt(input, { ...rejection, messageId: null })).toBe('delivery_unknown');
  });
  it('honors the same synthetic failure switch as individual scan mail', () => {
    process.env.MAIL_MOCK_SEND_RESULT = 'failure';
    expect(classifyMockBulkReceipt(input, new MockBulkMailProvider().submit(input))).toBe('temporary_rejection');
  });
});
