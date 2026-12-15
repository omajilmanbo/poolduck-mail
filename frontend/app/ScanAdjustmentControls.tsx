'use client';

import { FormEvent, ReactNode, useEffect, useState } from 'react';
import { ApiError, ApiNetworkError, ScanAdjustmentEvidence, ScanAdjustmentInput } from '../src/api/client';

export const historyButtonClass = 'rounded-md border border-slate-300 bg-white px-3 py-2 text-sm font-medium hover:bg-slate-50 disabled:cursor-not-allowed disabled:text-slate-400';
export const historyFieldClass = 'mt-1 block w-full min-w-0 rounded-md border border-slate-300 bg-white px-3 py-2';

export function HistoryTime({ value }: { value: string }) {
  const date = new Date(value);
  return <time dateTime={value}>{Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('ja-JP', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  })}</time>;
}

export function AdjustmentEvidence({ evidence }: { evidence: Partial<ScanAdjustmentEvidence> }) {
  if (!evidence.reason && !evidence.actor_user_id && !evidence.recorded_at) return null;
  return <dl className="mt-3 space-y-2 text-sm">
    {evidence.reason && <div><dt className="font-medium">変更理由</dt><dd className="whitespace-pre-wrap break-words">{evidence.reason}</dd></div>}
    {evidence.actor_user_id && <div><dt className="font-medium">登録者のユーザーID</dt><dd className="break-all">{evidence.actor_user_id}</dd></div>}
    {evidence.recorded_at && <div><dt className="font-medium">登録日時</dt><dd><HistoryTime value={evidence.recorded_at} /></dd></div>}
  </dl>;
}

export function isHistoryDenied(error: unknown) {
  return error instanceof ApiError && (error.status === 404 || (error.status === 403 && error.code !== 'SUBSCRIPTION_NOT_SENDABLE'));
}

export function HistoryDetail({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  return <section aria-label={title} className="border-y border-slate-200 bg-slate-50 px-4 py-4">
    <div className="flex items-center justify-between gap-3">
      <h3 className="font-semibold">{title}</h3>
      <button type="button" className={historyButtonClass} onClick={onClose}>詳細を閉じる</button>
    </div>
    {children}
  </section>;
}

const writeErrors: Record<string, string> = {
  SUBSCRIPTION_NOT_SENDABLE: '現在の契約状況では変更を保存できません。履歴は閲覧できます。',
  SCAN_ADJUSTMENT_TARGET_INACTIVE: '現在の拠点または利用者の状態では、この操作はできません。',
  SCAN_ADJUSTMENT_TARGET_CANCELED: 'このスキャンはキャンセルされました。',
  SCAN_ADJUSTMENT_VERSION_CONFLICT: '記録が更新されました。最新の入退室区分を確認し、もう一度入力してください。',
  SCAN_ADJUSTMENT_NO_CHANGE: '現在とは異なる入退室区分を選択してください。',
  SCAN_ADJUSTMENT_IDEMPOTENCY_CONFLICT: '保存済みの内容と異なります。先に履歴を確認してください。',
  SCAN_ADJUSTMENT_TIME_OUT_OF_RANGE: '拠点と利用者の登録後で、過去7日以内の入退室日時を指定してください。',
  SCAN_ADJUSTMENT_TIME_INVALID: '有効な入退室日時を入力してください。',
};

type AdjustmentFields = Pick<ScanAdjustmentInput, 'action' | 'reason'>;
type Submission = () => Promise<{ adjustment_id: string }>;
type AdjustmentOutcome = { receipt: Awaited<ReturnType<Submission>> } | { failure: unknown };
type AdjustmentAttempt = { send: Submission; outcome: Promise<AdjustmentOutcome> };
export type AdjustmentAttempts = Map<string, AdjustmentAttempt>;

export function ScanAdjustmentForm({ label, exclude, enabled, attempts, scope, children, prepare, onSaved, onRejected }: {
  label: string;
  exclude?: ScanAdjustmentInput['action'];
  enabled: boolean;
  attempts: AdjustmentAttempts;
  scope: string;
  children?: ReactNode;
  prepare: (fields: AdjustmentFields, key: string, form: FormData) => Submission | string;
  onSaved: (receipt: { adjustment_id: string }) => void;
  onRejected: (error: ApiError) => void;
}) {
  const [attempt, setAttempt] = useState(() => attempts.get(scope));
  const [retry, setRetry] = useState<AdjustmentAttempt>();
  const [error, setError] = useState('');
  const saving = attempt !== undefined && attempt !== retry;

  useEffect(() => {
    if (!attempt) return;
    let current = true;
    void attempt.outcome.then(result => {
      if (!current || attempts.get(scope) !== attempt) return;
      if ('receipt' in result) {
        attempts.delete(scope);
        setAttempt(undefined);
        setRetry(undefined);
        onSaved(result.receipt);
        return;
      }
      const { failure } = result;
      if (!(failure instanceof ApiError) || failure instanceof ApiNetworkError || failure.status >= 500 || failure.status === 408 || failure.status === 429) {
        setRetry(attempt);
        setError('保存結果を確認できませんでした。同じ内容で再試行するか、履歴を更新して確認してください。');
      } else {
        attempts.delete(scope);
        setAttempt(undefined);
        setRetry(undefined);
        setError((failure.code && Object.hasOwn(writeErrors, failure.code) && writeErrors[failure.code]) || (isHistoryDenied(failure)
          ? 'この記録は閲覧できません。' : '変更を保存できませんでした。入力内容を確認してください。'));
        onRejected(failure);
      }
    });
    return () => { current = false; };
  }, [attempt, attempts, onRejected, onSaved, scope]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const pending = attempts.get(scope);
    if ((!enabled && !retry) || (pending && pending !== retry)) return;
    setError('');
    let send = retry?.send;
    if (!send) {
      const form = new FormData(event.currentTarget);
      const action = form.get('action');
      const reason = String(form.get('reason') ?? '').trim();
      if (action !== 'entry' && action !== 'exit') { setError('入退室区分を選択してください。'); return; }
      if (!reason || [...reason].length > 500) { setError('変更理由を1～500文字で入力してください。'); return; }
      const prepared = prepare({ action, reason }, crypto.randomUUID(), form);
      if (typeof prepared === 'string') { setError(prepared); return; }
      send = prepared;
    }
    const outcome: Promise<AdjustmentOutcome> = Promise.resolve().then(send).then(receipt => ({ receipt }), (failure: unknown) => ({ failure }));
    const next = { send, outcome };
    attempts.set(scope, next);
    setAttempt(next);
    setRetry(undefined);
  }

  return <form onSubmit={submit} className="mt-4 space-y-3">
    <fieldset disabled={saving || retry !== undefined || !enabled} hidden={!!retry || (!enabled && !saving)} className="grid min-w-0 gap-3 sm:grid-cols-2">
      {children}
      <label className="text-sm font-medium">記録する入退室区分
        <select name="action" required defaultValue="" className={historyFieldClass}>
          <option value="" disabled>入室または退室を選択</option>
          {exclude !== 'entry' && <option value="entry">入室</option>}
          {exclude !== 'exit' && <option value="exit">退室</option>}
        </select>
      </label>
      <label className="text-sm font-medium sm:col-span-2">変更理由
        <textarea name="reason" required rows={3} className={historyFieldClass} />
      </label>
    </fieldset>
    <p className="text-xs text-slate-600">履歴だけを更新します。新たにメールは送信しません。送信待ちのメールの内容や送信予定は変わりません。</p>
    {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
    <button type="submit" className={historyButtonClass} hidden={!enabled && !attempt} disabled={saving || (!enabled && !retry)}>
      {saving ? '保存中…' : retry ? '保存を再試行' : label}
    </button>
  </form>;
}
