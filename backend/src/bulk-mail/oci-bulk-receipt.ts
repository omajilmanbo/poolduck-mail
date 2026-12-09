import { safeOciIdentifier } from '../mail-jobs/oci-email-delivery.provider';

type TargetState = 'accepted' | 'suppressed';
type Result =
  | { status: 'delivery_unknown' }
  | { status: 'accepted' | 'partial' | 'suppressed'; targetStates: TargetState[];
      providerMessageId: string; envelopeId: string; opcRequestId: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// OCI returns the suppressed recipients only. Resolve the complement against
// the exact attempted Bcc group, keeping its snapshot order for persistence.
export function reconcileOciBulkReceipt(rfcMessageId: string, bcc: readonly string[], wire: unknown): Result {
  const unknown = { status: 'delivery_unknown' } as const;
  if (!isRecord(wire) || !isRecord(wire.emailSubmittedResponse)) return unknown;
  const { messageId, envelopeId, suppressedRecipients } = wire.emailSubmittedResponse;
  const envelope = safeOciIdentifier(envelopeId);
  const request = safeOciIdentifier(wire.opcRequestId);
  if (!request || !envelope || !Array.isArray(suppressedRecipients)) return unknown;
  if (!/^<[^<>\s@]+@[^<>\s@]+>$/.test(rfcMessageId) || rfcMessageId.length > 255) return unknown;
  if (messageId !== rfcMessageId && messageId !== rfcMessageId.slice(1, -1)) return unknown;

  const targets = new Set(bcc);
  if (!targets.size || targets.size !== bcc.length) return unknown;
  const suppressed = new Set<string>();
  for (const entry of suppressedRecipients) {
    if (!isRecord(entry) || typeof entry.email !== 'string'
      || !targets.has(entry.email) || suppressed.has(entry.email)) return unknown;
    suppressed.add(entry.email);
  }

  let status: 'accepted' | 'partial' | 'suppressed' = 'accepted';
  if (suppressed.size) status = suppressed.size === targets.size ? 'suppressed' : 'partial';
  return {
    status, targetStates: bcc.map(address => suppressed.has(address) ? 'suppressed' : 'accepted'),
    providerMessageId: messageId, envelopeId: envelope, opcRequestId: request,
  };
}
