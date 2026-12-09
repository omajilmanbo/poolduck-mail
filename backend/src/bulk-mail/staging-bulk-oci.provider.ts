import { Injectable } from '@nestjs/common';
import { isDeepStrictEqual } from 'node:util';
import * as common from 'oci-common';
import { EmailDPClient } from 'oci-emaildataplane';
import { createAttemptMessageId } from '../mail-jobs/mail-message-id';
import { classifyOciSubmitError, safeOciIdentifier } from '../mail-jobs/oci-email-delivery.provider';
import { reconcileOciBulkReceipt } from './oci-bulk-receipt';
import { readStagingBulkConfig, StagingBulkConfig } from './staging-bulk-config';

type Input = { attemptId: string; messageId: string; subject: string; body: string; bcc: string[] };
type Receipt = ReturnType<typeof reconcileOciBulkReceipt>;
type Outcome = Exclude<Receipt, { status: 'delivery_unknown' }> | {
  status: 'temporary_rejection' | 'permanent_rejection' | 'delivery_unknown' | 'not_submitted';
  errorCode: string; opcRequestId?: string; closed: boolean;
};
const notSubmitted = (errorCode: string): Outcome => ({ status: 'not_submitted', errorCode, closed: true });
const unknownOutcome = (): Outcome => ({ status: 'delivery_unknown', errorCode: 'PROVIDER_OUTCOME_UNKNOWN', closed: false });

// Strip supplier text before the SDK's retrier can log it. Keep only the
// response facts used by the existing rejection classifier.
async function safeErrorResponse(response: Response): Promise<Response> {
  let code = 'Rejected';
  if (response.status === 400) {
    const details = await response.json().catch(() => null);
    if (details?.code === 'QuotaExceeded' || details?.code === 'LimitExceeded') code = details.code;
  } else {
    await response.body?.cancel().catch(() => {});
  }
  const id = safeOciIdentifier(response.headers.get('opc-request-id'));
  return Response.json({ code, message: 'OCI submission failed' }, {
    status: response.status, headers: id ? { 'opc-request-id': id } : undefined,
  });
}

export async function submitStagingBulkWithTransport(config: StagingBulkConfig, input: Input,
  transport: common.HttpClient, stillEnabled: () => boolean = () => true): Promise<Outcome> {
  if (!input.subject.startsWith('[POOLDUCK TEST]') || input.subject.includes('\0') || /[\r\n\u2028\u2029]/u.test(input.subject)
    || !input.body.trim() || !input.bcc.length || input.bcc.length > 2
    || new Set(input.bcc).size !== input.bcc.length
    || !input.bcc.every(address => config.recipients.some(p => p.email === address))
    || input.messageId !== createAttemptMessageId(input.attemptId, config.oci.messageIdDomain)) {
    return notSubmitted('STAGING_BULK_ENVELOPE_INVALID');
  }
  const details = {
    messageId: input.messageId,
    sender: { senderAddress: { email: config.oci.fromAddress }, compartmentId: config.oci.senderCompartmentId },
    recipients: { bcc: input.bcc.map(email => ({ email })) }, subject: input.subject, bodyText: input.body,
  };
  // Bound both the HTTP payload and a plain-text message with transfer encoding,
  // line folding and sender headers before attempting transport.
  const bytes = Buffer.byteLength(JSON.stringify(details));
  if (4096 + 4 * bytes > config.maxMessageBytes) return notSubmitted('STAGING_BULK_MESSAGE_TOO_LARGE');
  let invoked = false;
  const client = new EmailDPClient({ httpClient: {
    async send(request) {
      // The SDK has already serialized the final envelope. Only our five fields
      // and the exact Bcc entries are permitted. Never rewrite a recipient.
      if (invoked || !stillEnabled() || request.method !== 'POST' || typeof request.body !== 'string'
        || Buffer.byteLength(request.body) > config.maxMessageBytes
        || !isDeepStrictEqual(JSON.parse(request.body), details)) {
        throw new Error('STAGING_BULK_ENVELOPE_INVALID');
      }
      invoked = true;
      try {
        const response = await transport.send(request);
        return response.ok ? response : await safeErrorResponse(response);
      } catch {
        throw new Error('STAGING_BULK_TRANSPORT_UNKNOWN');
      }
    },
  } }, { retryConfiguration: common.NoRetryConfigurationDetails });
  client.regionId = config.oci.region;
  try {
    const response = await client.submitEmail({ submitEmailDetails: details, opcRequestId: input.attemptId,
      retryConfiguration: common.NoRetryConfigurationDetails });
    const result = reconcileOciBulkReceipt(input.messageId, input.bcc, response);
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
export class StagingBulkOciProvider {
  async submit(config: StagingBulkConfig, input: Input): Promise<Outcome> {
    const stillEnabled = () => readStagingBulkConfig()?.routeKey === config.routeKey;
    try {
      if (!stillEnabled()) return notSubmitted('STAGING_BULK_DISABLED');
      const identity = await new common.InstancePrincipalsAuthenticationDetailsProviderBuilder().build();
      const http = new common.FetchHttpClient(new common.DefaultRequestSigner(identity), undefined, {
        redirect: 'error', signal: AbortSignal.timeout(30_000),
      });
      return await submitStagingBulkWithTransport(config, input, http, stillEnabled);
    } catch {
      // Identity acquisition and the local config check occur before the guarded
      // transport. An unprovable error from a submitted request is handled above.
      return notSubmitted('STAGING_BULK_CONFIGURATION_UNAVAILABLE');
    }
  }
}
