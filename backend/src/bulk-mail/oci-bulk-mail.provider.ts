import { Injectable } from '@nestjs/common';
import { isDeepStrictEqual } from 'node:util';
import * as common from 'oci-common';
import { EmailDPClient } from 'oci-emaildataplane';
import { createAttemptMessageId } from '../mail-jobs/mail-message-id';
import { MailProviderConfig, parseMailProviderConfig } from '../mail-jobs/mail-provider.config';
import { classifyOciSubmitError, safeErrorResponse } from '../mail-jobs/oci-email-delivery.provider';
import { assertStagingMailEnvelope } from '../mail-jobs/staging-mail-egress';
import { reconcileOciBulkReceipt } from './oci-bulk-receipt';

type Config = Extract<MailProviderConfig, { kind: 'oci_email_delivery_https' }>;
type Input = { attemptId: string; messageId: string; subject: string; body: string; bcc: string[] };
type Receipt = ReturnType<typeof reconcileOciBulkReceipt>;
type Outcome = Exclude<Receipt, { status: 'delivery_unknown' }> | {
  status: 'temporary_rejection' | 'permanent_rejection' | 'delivery_unknown' | 'not_submitted';
  errorCode: string; opcRequestId?: string; closed: boolean;
};
const notSubmitted = (errorCode: string): Outcome => ({ status: 'not_submitted', errorCode, closed: true });
const unknownOutcome = (): Outcome => ({ status: 'delivery_unknown', errorCode: 'PROVIDER_OUTCOME_UNKNOWN', closed: false });

export async function submitOciBulkWithTransport(config: Config, input: Input,
  transport: common.HttpClient, stillEnabled: () => boolean = () => true): Promise<Outcome> {
  const envelope = { to: [], cc: [], bcc: [...input.bcc], subject: input.subject, body: input.body };
  try {
    assertStagingMailEnvelope(config.egress, envelope, 'bulk');
  } catch { return notSubmitted('STAGING_BULK_ENVELOPE_INVALID'); }
  if (input.messageId !== createAttemptMessageId(input.attemptId, config.messageIdDomain)) {
    return notSubmitted('STAGING_BULK_ENVELOPE_INVALID');
  }
  const details = {
    messageId: input.messageId,
    sender: { senderAddress: { email: config.fromAddress }, compartmentId: config.senderCompartmentId },
    recipients: { bcc: envelope.bcc.map(email => ({ email })) }, subject: envelope.subject, bodyText: envelope.body,
  };
  // Bound both the HTTP payload and a plain-text message with transfer encoding,
  // line folding and sender headers before attempting transport.
  const serialized = JSON.stringify(details);
  const expected = JSON.parse(serialized);
  const bytes = Buffer.byteLength(serialized);
  if (4096 + 4 * bytes > config.egress.maxMessageBytes) return notSubmitted('STAGING_BULK_MESSAGE_TOO_LARGE');
  let invoked = false;
  const client = new EmailDPClient({ httpClient: {
    async send(request) {
      // The SDK has already serialized the final envelope. Only our five fields
      // and the exact Bcc entries are permitted. Never rewrite a recipient.
      if (invoked || !stillEnabled() || request.method !== 'POST' || typeof request.body !== 'string'
        || Buffer.byteLength(request.body) > config.egress.maxMessageBytes
        || !isDeepStrictEqual(JSON.parse(request.body), expected)) {
        throw new Error('STAGING_BULK_ENVELOPE_INVALID');
      }
      // Strict equality above includes the whole serialized recipient envelope.
      // It rejects any additional To, Cc, headers or expansion before transport.
      assertStagingMailEnvelope(config.egress, envelope, 'bulk');
      invoked = true;
      try {
        const response = await transport.send(request);
        return response.ok ? response : await safeErrorResponse(response);
      } catch {
        throw new Error('STAGING_BULK_TRANSPORT_UNKNOWN');
      }
    },
  } }, { retryConfiguration: common.NoRetryConfigurationDetails });
  client.regionId = config.region;
  try {
    const response = await client.submitEmail({ submitEmailDetails: details, opcRequestId: input.attemptId,
      retryConfiguration: common.NoRetryConfigurationDetails });
    const result = reconcileOciBulkReceipt(input.messageId, envelope.bcc, response);
    return result.status === 'delivery_unknown' ? unknownOutcome() : result;
  } catch (error) {
    if (!invoked) return notSubmitted('STAGING_BULK_ENVELOPE_INVALID');
    const failure = classifyOciSubmitError(error);
    if (failure.disposition !== 'transient' && failure.disposition !== 'permanent') return unknownOutcome();
    return { status: failure.disposition === 'transient' ? 'temporary_rejection' : 'permanent_rejection',
      closed: true, errorCode: failure.errorCode!, opcRequestId: failure.opcRequestId };
  }
}

@Injectable()
export class OciBulkMailProvider {
  async submit(config: Config, input: Input): Promise<Outcome> {
    const stillEnabled = () => isDeepStrictEqual(parseMailProviderConfig(process.env), config);
    try {
      if (!stillEnabled()) return notSubmitted('STAGING_BULK_DISABLED');
      const identity = await new common.InstancePrincipalsAuthenticationDetailsProviderBuilder().build();
      const http = new common.FetchHttpClient(new common.DefaultRequestSigner(identity), undefined, {
        redirect: 'error', signal: AbortSignal.timeout(30_000),
      });
      return await submitOciBulkWithTransport(config, input, http, stillEnabled);
    } catch {
      // Identity acquisition and the local config check occur before the guarded
      // transport. An unprovable error from a submitted request is handled above.
      return notSubmitted('STAGING_BULK_CONFIGURATION_UNAVAILABLE');
    }
  }
}
