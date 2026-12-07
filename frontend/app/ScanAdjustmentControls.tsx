'use client';

import { FormEvent, ReactNode, useEffect, useState } from 'react';
import { ApiError, ApiNetworkError, ScanAdjustmentEvidence, ScanAdjustmentInput } from '../src/api/client';

export const historyButtonClass = 'rounded-md border border-slate-300 bg-white px-3 py-2 text-sm font-medium hover:bg-slate-50 disabled:cursor-not-allowed disabled:text-slate-400';
export const historyFieldClass = 'mt-1 block w-full rounded-md border border-slate-300 bg-white px-3 py-2';

export function HistoryTime({ value }: { value: string }) {
  const date = new Date(value);
  return <time dateTime={value}>{Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('ja-JP', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  })}</time>;
}

export function AdjustmentEvidence({ evidence }: { evidence: Partial<ScanAdjustmentEvidence> }) {
  if (!evidence.reason && !evidence.actor_user_id && !evidence.recorded_at) return null;
  return <dl className="mt-3 space-y-2 text-sm">
    {evidence.reason && <div><dt className="font-medium">调整原因</dt><dd className="whitespace-pre-wrap break-words">{evidence.reason}</dd></div>}
    {evidence.actor_user_id && <div><dt className="font-medium">操作者编号</dt><dd className="break-all">{evidence.actor_user_id}</dd></div>}
    {evidence.recorded_at && <div><dt className="font-medium">录入时间</dt><dd><HistoryTime value={evidence.recorded_at} /></dd></div>}
  </dl>;
}

export function isHistoryDenied(error: unknown) {
  return error instanceof ApiError && (error.status === 404 || (error.status === 403 && error.code !== 'SUBSCRIPTION_NOT_SENDABLE'));
}

export function HistoryDetail({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  return <section aria-label={title} className="border-y border-slate-200 bg-slate-50 px-4 py-4">
    <div className="flex items-center justify-between gap-3">
      <h3 className="font-semibold">{title}</h3>
      <button type="button" className={historyButtonClass} onClick={onClose}>关闭详情</button>
    </div>
    {children}
  </section>;
}

const writeErrors: Record<string, string> = {
  SUBSCRIPTION_NOT_SENDABLE: '当前订阅不允许保存调整，历史仍可查看。',
  SCAN_ADJUSTMENT_TARGET_INACTIVE: '目标地点或人员的当前状态不允许此操作。',
  SCAN_ADJUSTMENT_TARGET_CANCELED: '此扫码已取消。',
  SCAN_ADJUSTMENT_VERSION_CONFLICT: '此扫码已更新，请核对最新动作后重新填写。',
  SCAN_ADJUSTMENT_NO_CHANGE: '请选择不同于当前有效动作的方向。',
  SCAN_ADJUSTMENT_IDEMPOTENCY_CONFLICT: '本次请求与已保存的内容不一致，请先核对历史。',
  SCAN_ADJUSTMENT_TIME_OUT_OF_RANGE: '发生时间须在过去 7 天内，且不能早于地点或人员映射的创建时间。',
  SCAN_ADJUSTMENT_TIME_INVALID: '请填写有效的发生时间。',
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
        setError('保存结果未知。请用同一份内容重试，或先刷新历史核对。');
      } else {
        attempts.delete(scope);
        setAttempt(undefined);
        setRetry(undefined);
        setError((failure.code && writeErrors[failure.code]) || (isHistoryDenied(failure)
          ? '当前记录无法访问。' : '无法保存调整，请核对填写内容。'));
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
      if (action !== 'entry' && action !== 'exit') { setError('请选择调整动作。'); return; }
      if (!reason || [...reason].length > 500) { setError('请输入 1 至 500 个字符的调整原因。'); return; }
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
    <fieldset disabled={saving || retry !== undefined || !enabled} hidden={!!retry || (!enabled && !saving)} className="grid gap-3 sm:grid-cols-2">
      {children}
      <label className="text-sm font-medium">调整动作
        <select name="action" required defaultValue="" className={historyFieldClass}>
          <option value="" disabled>选择进入或离开</option>
          {exclude !== 'entry' && <option value="entry">进入</option>}
          {exclude !== 'exit' && <option value="exit">离开</option>}
        </select>
      </label>
      <label className="text-sm font-medium sm:col-span-2">调整原因
        <textarea name="reason" required rows={3} className={historyFieldClass} />
      </label>
    </fieldset>
    <p className="text-xs text-slate-600">调整只更新历史，不发送邮件。</p>
    {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
    <button type="submit" className={historyButtonClass} hidden={!enabled && !attempt} disabled={saving || (!enabled && !retry)}>
      {saving ? '保存中…' : retry ? '重试保存' : label}
    </button>
  </form>;
}
