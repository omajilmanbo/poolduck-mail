import { BulkMailProcessor } from '../src/bulk-mail/bulk-mail-processor.service';
import { MockBulkMailProvider } from '../src/bulk-mail/mock-bulk-mail.provider';

it('does not claim or submit a bulk group in real mode', async () => {
  const previous = process.env;
  process.env = {
    ...previous, APP_ENV: 'test', REAL_MAIL_SEND_ENABLED: 'false', MAIL_PROVIDER: 'oci_email_delivery_https',
  };
  try {
    const prisma = { $transaction: jest.fn() };
    const provider = new MockBulkMailProvider();
    const submit = jest.spyOn(provider, 'submit');
    expect(await new BulkMailProcessor(prisma as never, provider).processDueGroups()).toBe(0);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  } finally {
    process.env = previous;
  }
});
