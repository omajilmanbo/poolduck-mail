'use client';

import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AuditLogResponse, createApiClient } from '../../src/api/client';
import { auditActionLabel, auditActionLabels, auditResultLabels } from './labels';

type AuditPageResult = {
  query: string;
  cursors: (string | null)[];
  response: AuditLogResponse;
};

const ownAccountLabel = '我（管理员）';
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
      if (requestId === latestRequest.current) setError('操作记录加载失败，请重试。');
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
          user_id, status === 'inactive' ? `${username}（已停用）` : username,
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
      setExportError('操作记录导出失败，请检查筛选条件后重试。');
    } finally {
      setExporting(false);
    }
  }

  const operatorNames = operators === 'unavailable' ? null : operators;

  function actorName(id: string | null) {
    if (!id) return '未记录操作者';
    if (id === managerId) return ownAccountLabel;
    return operatorNames?.get(id) ?? '无法识别的账号';
  }

  const next = page?.response.next_cursor;
  const pageNumber = page?.cursors.length ?? 1;
  const navigationButton = 'rounded border px-3 py-2 disabled:cursor-not-allowed disabled:text-stone-400';

  if (!authorized) return <main className="min-h-screen bg-stone-100 p-6">正在验证权限…</main>;

  return (
    <main className="min-h-screen bg-stone-100 p-6">
      <div className="mx-auto max-w-6xl space-y-5">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-2xl font-semibold">操作记录</h1>
          <a href="/" className="text-sm text-emerald-700">返回工作台</a>
        </header>
        <form onSubmit={submit} className="space-y-4 rounded border bg-white p-4 text-sm">
          <div className="flex flex-wrap gap-3">
            <div className="grid gap-1">
              <label htmlFor="audit-from">开始时间</label>
              <input id="audit-from" type="datetime-local" required value={from} onChange={(e) => setFrom(e.target.value)} className={filterInput} />
            </div>
            <div className="grid gap-1">
              <label htmlFor="audit-to">结束时间</label>
              <input id="audit-to" type="datetime-local" required value={to} onChange={(e) => setTo(e.target.value)} className={filterInput} />
            </div>
            <div className="grid gap-1">
              <label htmlFor="audit-action">操作类型</label>
              <select id="audit-action" value={action} onChange={(e) => setAction(e.target.value)} className={filterInput}>
                <option value="">全部操作</option>
                {Array.from(auditActionLabels, ([code, label]) => <option key={code} value={code}>{label}</option>)}
              </select>
            </div>
            <div className="grid gap-1">
              <label htmlFor="audit-result">结果</label>
              <select id="audit-result" value={result} onChange={(e) => setResult(e.target.value)} className={filterInput}>
                <option value="">全部结果</option>
                {Array.from(auditResultLabels, ([code, label]) => <option key={code} value={code}>{label}</option>)}
              </select>
            </div>
          </div>
          <details className="border-t pt-3">
            <summary className="cursor-pointer font-medium">更多筛选</summary>
            <div className="mt-3 grid w-fit gap-1">
              <label htmlFor="audit-actor">操作者</label>
              <select id="audit-actor" value={actor} onChange={(e) => setActor(e.target.value)} className={filterInput}>
                <option value="">全部操作者</option>
                <option value={managerId}>{ownAccountLabel}</option>
                {operatorNames && Array.from(operatorNames, ([id, label]) => <option key={id} value={id}>{label}</option>)}
              </select>
            </div>
            {!operators && <p className="mt-2 text-stone-600">正在加载操作员账号…</p>}
            {operators === 'unavailable' && (
              <p className="mt-2 text-stone-600">暂时无法加载操作员账号，仍可查看全部记录或按自己筛选。</p>
            )}
          </details>
          <div className="flex flex-wrap gap-3">
            <button className="rounded bg-emerald-700 px-4 py-2 text-white">查询</button>
            <button type="button" disabled={exporting} onClick={() => void exportCsv()} className="rounded border px-4 py-2 disabled:text-stone-400">导出 CSV</button>
          </div>
          {exportError && <p role="alert" className="text-red-700">{exportError}</p>}
        </form>
        {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
        <section aria-busy={loading} className="overflow-x-auto rounded border bg-white">
          <table aria-label="操作记录" className="min-w-full text-left text-sm">
            <thead>
              <tr>
                <th className="p-3">时间</th>
                <th className="p-3">操作类型</th>
                <th className="p-3">操作者</th>
                <th className="p-3">资源</th>
                <th className="p-3">结果</th>
                <th className="p-3">脱敏元数据</th>
              </tr>
            </thead>
            <tbody>
              {page?.response.items.map((row) => (
                <tr className="border-t" key={row.audit_log_id}>
                  <td className="whitespace-nowrap p-3">{new Date(row.created_at).toLocaleString('zh-CN')}</td>
                  <td className="p-3">{auditActionLabel(row.action)}</td>
                  <td className="p-3">{actorName(row.actor_user_id)}</td>
                  <td className="p-3">{row.resource_type}/{row.resource_id}</td>
                  <td className="p-3">{auditResultLabels.get(row.result) ?? '未知结果'}</td>
                  <td className="max-w-md truncate p-3 font-mono text-xs">{JSON.stringify(row.metadata)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {!loading && page?.response.items.length === 0 && (
            <p className="border-t p-3 text-sm text-stone-600">暂无符合条件的操作记录。</p>
          )}
        </section>
        <nav aria-label="操作记录分页" className="flex flex-wrap items-center gap-3 text-sm">
          <button type="button" disabled={loading || pageNumber === 1} onClick={() => page && void load(page.query, page.cursors.slice(0, -1))} className={navigationButton}>上一页</button>
          <button type="button" disabled={loading || !next} onClick={() => page && next && void load(page.query, [...page.cursors, next])} className={navigationButton}>下一页</button>
          <span role="status" className="text-stone-600">
            {loading ? '正在加载操作记录…' : page && `第 ${pageNumber} 页 · ${page.response.items.length} 条记录`}
          </span>
        </nav>
      </div>
    </main>
  );
}
