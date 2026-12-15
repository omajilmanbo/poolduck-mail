'use client';

import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AuditLogResponse, createApiClient } from '../../src/api/client';
import { auditActionLabel, auditActionLabels, auditResourceLabel, auditResultLabels, auditSummary } from './labels';

type AuditPageResult = {
  query: string;
  cursors: (string | null)[];
  response: AuditLogResponse;
};

const ownAccountLabel = '自分（管理者）';
const filterInput = 'rounded border p-2';

function localInput(date: Date) {
  const shifted = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return shifted.toISOString().slice(0, 16);
}

function defaultRange() {
  const minute = 60_000;
  const now = Date.now() / minute;
  const from = new Date(Math.floor(now) * minute - 7 * 86_400_000);
  // Round the end up so the minute-precision input includes records from this minute.
  const to = new Date(Math.ceil(now) * minute);
  return { from, to };
}

function filterParams(from: Date, to: Date, action = '', result = '', actor = '') {
  return new URLSearchParams({
    created_from: from.toISOString(),
    created_to: to.toISOString(),
    ...(action ? { action } : {}),
    ...(result ? { result } : {}),
    ...(actor ? { actor_user_id: actor } : {}),
  }).toString();
}

export default function AuditPage() {
  const api = useMemo(() => createApiClient(), []);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [action, setAction] = useState('');
  const [result, setResult] = useState('');
  const [actor, setActor] = useState('');
  const [managerId, setManagerId] = useState('');
  const [operators, setOperators] = useState<Map<string, string> | 'unavailable' | null>(null);
  const [page, setPage] = useState<AuditPageResult | null>(null);
  const [authorized, setAuthorized] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [exportError, setExportError] = useState('');
  const [exporting, setExporting] = useState(false);
  const latestRequest = useRef(0);

  const load = useCallback(async (query: string, cursors: (string | null)[]) => {
    const requestId = ++latestRequest.current;
    setLoading(true);
    setError('');
    const params = new URLSearchParams(query);
    const cursor = cursors.at(-1);
    if (cursor) params.set('cursor', cursor);

    try {
      const response = await api.getAuditLogs(params.toString());
      if (requestId === latestRequest.current) setPage({ query, cursors, response });
    } catch {
      if (requestId === latestRequest.current) setError('操作履歴を読み込めませんでした。もう一度お試しください。');
    } finally {
      if (requestId === latestRequest.current) setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    let active = true;
    api.getMe().then(({ user }) => {
      if (!active) return;
      if (user.role !== 'tenant_manager') {
        window.location.href = '/';
        return;
      }
      const initial = defaultRange();
      setFrom(localInput(initial.from));
      setTo(localInput(initial.to));
      setManagerId(user.user_id);
      setAuthorized(true);
      void load(filterParams(initial.from, initial.to), [null]);
      void api.getUsers().then((rows) => {
        if (!active) return;
        setOperators(new Map(rows.map(({ user_id, username, status }) => [
          user_id, status === 'inactive' ? `${username}（無効）` : username,
        ])));
      }).catch(() => {
        if (active) setOperators('unavailable');
      });
    }).catch(() => {
      if (active) window.location.href = '/';
    });
    return () => {
      active = false;
      latestRequest.current += 1;
    };
  }, [api, load]);

  function submit(event: FormEvent) {
    event.preventDefault();
    void load(filterParams(new Date(from), new Date(to), action, result, actor), [null]);
  }

  async function exportCsv() {
    setExportError('');
    setExporting(true);
    try {
      await api.exportAuditLogs(filterParams(new Date(from), new Date(to), action, result, actor));
    } catch {
      setExportError('操作履歴を出力できませんでした。検索条件を確認し、もう一度お試しください。');
    } finally {
      setExporting(false);
    }
  }

  const operatorNames = operators === 'unavailable' ? null : operators;

  function actorName(id: string | null) {
    if (!id) return '操作者の記録なし';
    if (id === managerId) return ownAccountLabel;
    return operatorNames?.get(id) ?? '不明なユーザー';
  }

  const next = page?.response.next_cursor;
  const pageNumber = page?.cursors.length ?? 1;
  const navigationButton = 'rounded border px-3 py-2 disabled:cursor-not-allowed disabled:text-stone-400';

  if (!authorized) return <main className="min-h-screen bg-stone-100 p-6">権限を確認しています…</main>;

  return (
    <main className="min-h-screen bg-stone-100 p-6">
      <div className="mx-auto max-w-6xl space-y-5">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-2xl font-semibold">操作履歴</h1>
          <a href="/" className="text-sm text-emerald-700">スキャン画面に戻る</a>
        </header>
        <form onSubmit={submit} className="space-y-4 rounded border bg-white p-4 text-sm">
          <div className="flex flex-wrap gap-3">
            <div className="grid gap-1">
              <label htmlFor="audit-from">開始日時</label>
              <input id="audit-from" type="datetime-local" required value={from} onChange={(e) => setFrom(e.target.value)} className={filterInput} />
            </div>
            <div className="grid gap-1">
              <label htmlFor="audit-to">終了日時</label>
              <input id="audit-to" type="datetime-local" required value={to} onChange={(e) => setTo(e.target.value)} className={filterInput} />
            </div>
            <div className="grid gap-1">
              <label htmlFor="audit-action">操作の種類</label>
              <select id="audit-action" value={action} onChange={(e) => setAction(e.target.value)} className={filterInput}>
                <option value="">すべての操作</option>
                {Array.from(auditActionLabels, ([code, label]) => <option key={code} value={code}>{label}</option>)}
              </select>
            </div>
            <div className="grid gap-1">
              <label htmlFor="audit-result">結果</label>
              <select id="audit-result" value={result} onChange={(e) => setResult(e.target.value)} className={filterInput}>
                <option value="">すべての結果</option>
                {Array.from(auditResultLabels, ([code, label]) => <option key={code} value={code}>{label}</option>)}
              </select>
            </div>
          </div>
          <details className="border-t pt-3">
            <summary className="cursor-pointer font-medium">詳細条件</summary>
            <div className="mt-3 grid w-fit gap-1">
              <label htmlFor="audit-actor">操作者</label>
              <select id="audit-actor" value={actor} onChange={(e) => setActor(e.target.value)} className={filterInput}>
                <option value="">すべての操作者</option>
                <option value={managerId}>{ownAccountLabel}</option>
                {operatorNames && Array.from(operatorNames, ([id, label]) => <option key={id} value={id}>{label}</option>)}
              </select>
            </div>
            {!operators && <p className="mt-2 text-stone-600">オペレーターを読み込んでいます…</p>}
            {operators === 'unavailable' && (
              <p className="mt-2 text-stone-600">オペレーターを読み込めませんでした。すべての操作履歴の表示と、ご自身の履歴の絞り込みは可能です。</p>
            )}
          </details>
          <div className="flex flex-wrap gap-3">
            <button className="rounded bg-emerald-700 px-4 py-2 text-white">検索</button>
            <button type="button" disabled={exporting} onClick={() => void exportCsv()} className="rounded border px-4 py-2 disabled:text-stone-400">CSV出力</button>
          </div>
          {exportError && <p role="alert" className="text-red-700">{exportError}</p>}
        </form>
        {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
        <section aria-busy={loading} className="overflow-x-auto rounded border bg-white">
          <table aria-label="操作履歴" className="min-w-full text-left text-sm">
            <thead>
              <tr>
                <th className="p-3">日時</th>
                <th className="p-3">操作の種類</th>
                <th className="p-3">操作者</th>
                <th className="p-3">対象</th>
                <th className="p-3">結果</th>
                <th className="p-3">詳細</th>
              </tr>
            </thead>
            <tbody>
              {page?.response.items.map((row) => (
                <tr className="border-t" key={row.audit_log_id}>
                  <td className="whitespace-nowrap p-3">{new Date(row.created_at).toLocaleString('ja-JP')}</td>
                  <td className="p-3">{auditActionLabel(row.action)}</td>
                  <td className="p-3">{actorName(row.actor_user_id)}</td>
                  <td className="p-3">{auditResourceLabel(row.resource_type, row.resource_id)}</td>
                  <td className="p-3">{auditResultLabels.get(row.result) ?? '結果不明'}</td>
                  <td className="max-w-md break-words p-3">{auditSummary(row.metadata, row.resource_type)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {!loading && page?.response.items.length === 0 && (
            <p className="border-t p-3 text-sm text-stone-600">条件に一致する操作履歴はありません。</p>
          )}
        </section>
        <nav aria-label="操作履歴のページ切り替え" className="flex flex-wrap items-center gap-3 text-sm">
          <button type="button" disabled={loading || pageNumber === 1} onClick={() => page && void load(page.query, page.cursors.slice(0, -1))} className={navigationButton}>前のページ</button>
          <button type="button" disabled={loading || !next} onClick={() => page && next && void load(page.query, [...page.cursors, next])} className={navigationButton}>次のページ</button>
          <span role="status" className="text-stone-600">
            {loading ? '操作履歴を読み込んでいます…' : page && `${pageNumber}ページ目・${page.response.items.length}件`}
          </span>
        </nav>
      </div>
    </main>
  );
}
