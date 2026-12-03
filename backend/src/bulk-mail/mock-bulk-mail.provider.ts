import { Injectable } from '@nestjs/common';

export type MockBulkSubmission = {
  attemptId: string;
  messageId: string;
  subject: string;
  body: string;
  bcc: string[];
};

export type MockBulkReceipt = {
  messageId: string;
  accepted: string[];
  suppressed: string[];
} & ({ kind: 'accepted' } | { kind: 'rejected'; code: '429' | 'permanent' });

@Injectable()
export class MockBulkMailProvider {
  // Synchronous and local. No address or content is retained by the mock.
  submit(input: MockBulkSubmission): MockBulkReceipt {
    const result = process.env.MAIL_MOCK_SEND_RESULT?.toLowerCase();
    if (result === 'failure' || result === 'failed') {
      return { kind: 'rejected', messageId: input.messageId, code: '429', accepted: [], suppressed: [] };
    }
    return { kind: 'accepted', messageId: input.messageId, accepted: [...input.bcc], suppressed: [] };
  }
}

export function classifyMockBulkReceipt(input: MockBulkSubmission, receipt: unknown) {
  if (!receipt || typeof receipt !== 'object') return 'delivery_unknown';
  const value = receipt as Partial<MockBulkReceipt>;
  if (value.messageId !== input.messageId || !Array.isArray(value.accepted) || !Array.isArray(value.suppressed)) {
    return 'delivery_unknown';
  }
  if (value.kind === 'rejected' && value.accepted.length === 0 && value.suppressed.length === 0) {
    if (value.code === '429') return 'temporary_rejection';
    if (value.code === 'permanent') return 'permanent_rejection';
  }
  if (value.kind !== 'accepted') return 'delivery_unknown';

  const reported = [...value.accepted, ...value.suppressed];
  const targets = new Set(input.bcc);
  if (reported.length !== targets.size || new Set(reported).size !== targets.size
    || reported.some(address => !targets.has(address))) return 'delivery_unknown';
  if (!value.suppressed.length) return 'accepted';
  return value.accepted.length ? 'partial' : 'suppressed';
}
