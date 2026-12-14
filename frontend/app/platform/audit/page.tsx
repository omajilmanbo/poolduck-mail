'use client';
import { FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { ApiError, PlatformAuditItem, createPlatformApiClient } from '../../../src/api/client';

import { auditResultLabels } from '../../audit/labels';
import { platformActions, platformDetails, platformResources, targetTenantLabel } from './labels';

type Filters = { from: string; to: string; admin: string; action: string; result: string; tenant: string };
const empty: Filters = { from: '', to: '', admin: '', action: '', result: '', tenant: '' };

function paramsFor(filters: Filters, cursor: string | null) {
  const params = new URLSearchParams({ limit: '25' });
  if (filters.from) params.set('created_from', new Date(filters.from).toISOString());
  if (filters.to) params.set('created_to', new Date(filters.to).toISOString());
  if (filters.admin) params.set('platform_admin_id', filters.admin.trim());
  if (filters.action) params.set('action', filters.action.trim());
  if (filters.result) params.set('result', filters.result);
  if (filters.tenant) params.set('target_tenant_id', filters.tenant.trim());
  if (cursor) params.set('cursor', cursor);
  return params;
}

export default function PlatformAuditPage() {
  const api = useMemo(() => createPlatformApiClient(), []);
  const [draft, setDraft] = useState<Filters>(empty);
  const [filters, setFilters] = useState<Filters>(empty);
  const [cursor, setCursor] = useState<string | null>(null);
  const [back, setBack] = useState<Array<string | null>>([]);
  const [next, setNext] = useState<string | null>(null);
  const [items, setItems] = useState<PlatformAuditItem[]>([]);
  const [selected, setSelected] = useState<PlatformAuditItem | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [cleaned, setCleaned] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const page = await api.getPlatformAudits(paramsFor(filters, cursor));
      setItems(page.items);
      setNext(page.next_cursor);
      setCleaned(page.items.length === 0 && cursor !== null);
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) {
        window.location.replace('/platform/login');
        return;
      }
      setItems([]);
      setNext(null);
      setError(caught instanceof ApiError && caught.status === 400
        ? '検索条件を確認し、もう一度検索してください。'
        : '操作履歴を読み込めませんでした。もう一度お試しください。');
    } finally {
      setLoading(false);
    }
  }, [api, filters, cursor]);

  useEffect(() => { void load(); }, [load]);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (draft.from && draft.to && new Date(draft.from) > new Date(draft.to)) {
      setError('開始日時は終了日時以前に設定してください。');
      return;
    }
    setBack([]);
    setCursor(null);
    setSelected(null);
    setFilters({ ...draft });
  }

  return <main className="mx-auto min-h-screen max-w-7xl px-4 py-6 text-slate-100 sm:px-6">
    <header className="mb-6 flex items-center justify-between gap-4">
      <div><h1 className="text-2xl font-semibold">プラットフォームの操作履歴</h1><p className="text-sm text-slate-400">1ページに最大25件の操作履歴を表示します。</p></div>
      <a href="/platform" className="rounded border border-slate-600 px-3 py-2 text-sm">管理画面に戻る</a>
    </header>
    <form onSubmit={submit} className="grid gap-3 rounded-lg border border-slate-700 bg-slate-900 p-4 sm:grid-cols-3" aria-label="操作履歴の検索条件">
      <label className="text-sm">開始日時<input aria-label="開始日時" type="datetime-local" value={draft.from} onChange={e => setDraft({ ...draft, from: e.target.value })} className="mt-1 w-full rounded border border-slate-600 bg-slate-950 p-2" /></label>
      <label className="text-sm">終了日時<input aria-label="終了日時" type="datetime-local" value={draft.to} onChange={e => setDraft({ ...draft, to: e.target.value })} className="mt-1 w-full rounded border border-slate-600 bg-slate-950 p-2" /></label>
      <label className="text-sm">管理者ID<input aria-label="管理者ID" value={draft.admin} onChange={e => setDraft({ ...draft, admin: e.target.value })} className="mt-1 w-full rounded border border-slate-600 bg-slate-950 p-2" /></label>
      <label className="text-sm">操作の種類
        <select aria-label="操作の種類" value={draft.action} onChange={e => setDraft({ ...draft, action: e.target.value })} className="mt-1 w-full rounded border border-slate-600 bg-slate-950 p-2">
          <option value="">すべての操作</option>
          {Array.from(platformActions, ([code, label]) => <option key={code} value={code}>{label}</option>)}
        </select>
      </label>
      <label className="text-sm">結果
        <select aria-label="結果" value={draft.result} onChange={e => setDraft({ ...draft, result: e.target.value })} className="mt-1 w-full rounded border border-slate-600 bg-slate-950 p-2">
          <option value="">すべての結果</option>
          {Array.from(auditResultLabels, ([code, label]) => <option key={code} value={code}>{label}</option>)}
        </select>
      </label>
      <label className="text-sm">対象テナントID<input aria-label="対象テナントID" value={draft.tenant} onChange={e => setDraft({ ...draft, tenant: e.target.value })} className="mt-1 w-full rounded border border-slate-600 bg-slate-950 p-2" /></label>
      <div className="sm:col-span-3"><button className="rounded bg-cyan-500 px-4 py-2 font-semibold text-slate-950">検索</button></div>
    </form>
    {error && <p role="alert" className="mt-4 rounded border border-red-700 p-3 text-red-300">{error}</p>}
    {loading ? <p className="mt-5">読み込んでいます…</p> : items.length === 0 && !error ? <p className="mt-5 text-slate-300">{cleaned ? 'このページの記録は削除されたか、検索条件に一致しなくなりました。' : '条件に一致する操作履歴はありません。保存期間を過ぎた記録は削除されている場合があります。'}</p> : null}
    {items.length > 0 && (
      <div className="mt-5 overflow-x-auto rounded-lg border border-slate-700">
        <table className="min-w-full text-left text-sm" aria-label="操作履歴">
          <thead className="bg-slate-900"><tr>
            {['日時', '操作者', '操作の種類', '結果', '対象', '対象テナント', '詳細'].map(label =>
              <th key={label} className="p-3">{label}</th>)}
          </tr></thead>
          <tbody>{items.map(item => (
            <tr key={item.audit_id} className="border-t border-slate-700">
              <td className="p-3 whitespace-nowrap">{new Date(item.created_at).toLocaleString('ja-JP')}</td>
              <td className="p-3">{item.platform_admin_id ? '管理者' : 'システム'}</td>
              <td className="p-3">{platformActions.get(item.action) ?? '不明な操作'}</td>
              <td className="p-3">{auditResultLabels.get(item.result) ?? '結果不明'}</td>
              <td className="p-3">{platformResources.get(item.resource_type) ?? '不明な対象'}</td>
              <td className="p-3">{targetTenantLabel(item)}</td>
              <td className="p-3"><button onClick={() => setSelected(item)} className="text-cyan-300 underline">詳細を表示</button></td>
            </tr>
          ))}</tbody>
        </table>
      </div>
    )}
    <nav className="mt-4 flex gap-3" aria-label="ページ切り替え"><button disabled={back.length === 0 || loading} onClick={() => { setCursor(back.at(-1) ?? null); setBack(back.slice(0, -1)); setSelected(null); }} className="rounded border border-slate-600 px-3 py-2 disabled:opacity-40">前のページ</button><button disabled={!next || loading} onClick={() => { setBack([...back, cursor]); setCursor(next); setSelected(null); }} className="rounded border border-slate-600 px-3 py-2 disabled:opacity-40">次のページ</button></nav>
    {selected && (
      <section className="mt-5 rounded-lg border border-slate-700 bg-slate-900 p-4" aria-label="操作の詳細">
        <div className="flex justify-between">
          <h2 className="font-semibold">操作の詳細</h2>
          <button onClick={() => setSelected(null)}>閉じる</button>
        </div>
        <p className="mt-3 text-sm">{new Date(selected.created_at).toLocaleString('ja-JP')}・{platformActions.get(selected.action) ?? '不明な操作'}</p>
        <p className="mt-2 text-sm">{platformDetails(selected.metadata)}</p>
      </section>
    )}
  </main>;
}
