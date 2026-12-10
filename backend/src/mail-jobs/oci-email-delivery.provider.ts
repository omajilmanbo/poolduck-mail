import * as common from 'oci-common';
import * as emaildataplane from 'oci-emaildataplane';
import { isDeepStrictEqual } from 'node:util';
import { MailProvider, MailProviderSendInput, MailProviderSendResult } from './mail-provider.types';
import { MailProviderConfig } from './mail-provider.config';
import { createAttemptMessageId } from './mail-message-id';
import { assertStagingMailEnvelope } from './staging-mail-egress';

export type OciMailConfig = Extract<MailProviderConfig, { kind: 'oci_email_delivery_https' }>;
export type OciSubmitClient = Pick<emaildataplane.EmailDPClient, 'submitEmail'>;

class ScanSubmissionBlocked extends Error {}

// The final SDK payload must still be the exact, checked snapshot. Disable
// redirects and implicit resubmission; each attempt owns a single HTTP POST.
export function guardedScanClient(config: OciMailConfig, transport: common.HttpClient): OciSubmitClient {
  return {
    async submitEmail(request) {
      const expected = JSON.parse(JSON.stringify(request.submitEmailDetails));
      let invoked = false;
      const sdk = new emaildataplane.EmailDPClient({ httpClient: { async send(http) {
        if (invoked || http.method !== 'POST' || typeof http.body !== 'string'
          || Buffer.byteLength(http.body) > config.egress.maxMessageBytes
          || !isDeepStrictEqual(JSON.parse(http.body), expected)) throw new Error('STAGING_MAIL_EGRESS_DENIED');
        invoked = true;
        try {
          const response = await transport.send(http);
          return response.ok ? response : await safeErrorResponse(response);
        } catch {
          throw new Error('OCI_TRANSPORT_UNKNOWN');
        }
      } } }, { retryConfiguration: common.NoRetryConfigurationDetails });
      sdk.regionId = config.region;
      try {
        return await sdk.submitEmail(request);
      } catch (error) {
        if (!invoked) throw new ScanSubmissionBlocked();
        throw error;
      }
    },
  };
}

export type OciMailSubmissionResult = MailProviderSendResult & {
  rfcMessageId: string;
};

export function safeOciIdentifier(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= 512
    && /^[A-Za-z0-9._:/-]+$/.test(value) ? value : undefined;
}

// Strip supplier text before the SDK's retrier can log it. Keep only the
// response facts used by the existing rejection classifier.
export async function safeErrorResponse(response: Response): Promise<Response> {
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

export function classifyOciSubmitError(error: unknown): Pick<MailProviderSendResult, 'disposition' | 'errorCode' | 'opcRequestId'> {
  if (error instanceof ScanSubmissionBlocked) {
    return { disposition: 'permanent', errorCode: 'STAGING_MAIL_EGRESS_DENIED' };
  }
  if (!(error instanceof common.OciError)) {
    return { disposition: 'unknown', errorCode: 'PROVIDER_OUTCOME_UNKNOWN' };
  }
  const opcRequestId = safeOciIdentifier(error.opcRequestId);
  const status = error.statusCode;
  if (status === 429 || (status === 400 && ['QuotaExceeded', 'LimitExceeded'].includes(error.serviceCode))) {
    return { disposition: 'transient', errorCode: 'OCI_QUOTA_REJECTED', opcRequestId };
  }
  if (status === 401 || status === 403) {
    return { disposition: 'permanent', errorCode: 'OCI_AUTH_REJECTED', opcRequestId };
  }
  if (status >= 400 && status < 500 && ![408, 425, 499].includes(status)) {
    return { disposition: 'permanent', errorCode: 'OCI_REQUEST_REJECTED', opcRequestId };
  }
  return { disposition: 'unknown', errorCode: 'PROVIDER_OUTCOME_UNKNOWN', opcRequestId };
}

export class OciEmailDeliveryProvider implements MailProvider {
  constructor(
    private readonly config: OciMailConfig,
    private readonly client: OciSubmitClient,
  ) {}

  // Only call this factory for an explicitly approved Staging real-mail configuration.
  // Fake clients are injected directly in Local/CI tests, so they never contact IMDS.
  static async createForStaging(config: OciMailConfig): Promise<OciEmailDeliveryProvider> {
    const authProvider = await new common.InstancePrincipalsAuthenticationDetailsProviderBuilder().build();
    const transport = new common.FetchHttpClient(new common.DefaultRequestSigner(authProvider), undefined, { redirect: 'error' });
    return new OciEmailDeliveryProvider(config, guardedScanClient(config, transport));
  }

  async send(input: MailProviderSendInput): Promise<OciMailSubmissionResult> {
    const rfcMessageId = createAttemptMessageId(input.attemptId, this.config.messageIdDomain);
    const submitEmailDetails = {
      messageId: rfcMessageId,
      sender: {
        senderAddress: { email: this.config.fromAddress },
        compartmentId: this.config.senderCompartmentId,
      },
      recipients: { to: [{ email: input.toEmail }] },
      subject: input.subject,
      bodyText: input.body,
    };
    try {
      assertStagingMailEnvelope(this.config.egress, {
        to: [input.toEmail], cc: [], bcc: [], subject: input.subject, body: input.body,
      }, 'scan');
      if (4096 + 4 * Buffer.byteLength(JSON.stringify(submitEmailDetails)) > this.config.egress.maxMessageBytes) {
        throw new Error('STAGING_MAIL_EGRESS_DENIED');
      }
    } catch {
      return { provider: 'oci_email_delivery_https', success: false, disposition: 'permanent',
        errorCode: 'STAGING_MAIL_EGRESS_DENIED', rfcMessageId };
    }
    try {
      const response = await this.client.submitEmail({
        opcRequestId: input.attemptId, retryConfiguration: common.NoRetryConfigurationDetails, submitEmailDetails,
      });
      const receipt = response.emailSubmittedResponse;
      if (!receipt?.messageId || receipt.messageId.length > 255
        || !receipt.envelopeId || receipt.envelopeId.length > 512
        || !safeOciIdentifier(response.opcRequestId)
        || !Array.isArray(receipt.suppressedRecipients) || receipt.suppressedRecipients.length > 1
        || receipt.suppressedRecipients.some(recipient => recipient.email !== input.toEmail)) {
        throw new Error('OCI_EMAIL_SUBMIT_RESPONSE_INVALID');
      }
      const suppressed = receipt.suppressedRecipients.length > 0;
      return {
        provider: 'oci_email_delivery_https',
        success: !suppressed,
        disposition: suppressed ? 'suppressed' : 'accepted',
        ...(suppressed ? { errorCode: 'RECIPIENT_SUPPRESSED' as const } : {}),
        providerMessageId: receipt.messageId,
        rfcMessageId,
        envelopeId: receipt.envelopeId,
        opcRequestId: response.opcRequestId,
      };
    } catch (error) {
      return { provider: 'oci_email_delivery_https', success: false, rfcMessageId, ...classifyOciSubmitError(error) };
    }
  }
}
