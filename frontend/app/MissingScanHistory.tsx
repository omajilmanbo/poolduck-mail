'use client';

import { useEffect, useState } from 'react';
import { ApiError, LocationItem, MissingScanDetail, MissingScanItem, PersonMapping, createApiClient, scanActionLabel } from '../src/api/client';
import { AdjustmentAttempts, AdjustmentEvidence, HistoryDetail, HistoryTime, ScanAdjustmentForm, historyButtonClass, historyFieldClass, isHistoryDenied } from './ScanAdjustmentControls';

export function localDayBoundary(value: string, nextDay = false) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const calendar = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(calendar.getTime()) || calendar.toISOString().slice(0, 10) !== value) return undefined;
  if (nextDay) calendar.setUTCDate(calendar.getUTCDate() + 1);
  const nextDate = calendar.toISOString().split('T')[0];
  if (nextDate.length !== 10) return undefined;
  return new Date(`${nextDate}T00:00:00`).toISOString();
}

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

function localOccurrences(input: string) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/.test(input)) return [];
  const wallTime = Date.parse(`${input}Z`);
  if (!Number.isFinite(wallTime) || !new Date(wallTime).toISOString().startsWith(input)) return [];
  // Sample offsets on either side of a local clock change, then verify each exact local projection.
  const nearbyOffsets = new Set([-DAY_MS, 0, DAY_MS].map(delta => new Date(wallTime + delta).getTimezoneOffset()));
  return Array.from(nearbyOffsets).sort((a, b) => a - b).flatMap(offset => {
    const instant = new Date(wallTime + offset * MINUTE_MS);
    return instant.getTimezoneOffset() === offset ? [{ iso: instant.toISOString(), offset }] : [];
  });
}

function offsetLabel(offset: number) {
  const minutes = Math.abs(offset);
  const hours = String(Math.floor(minutes / 60)).padStart(2, '0');
  return `UTC${offset > 0 ? '-' : '+'}${hours}:${String(minutes % 60).padStart(2, '0')}`;
}

function OccurrenceField() {
  const [localTime, setLocalTime] = useState('');
  const instants = localOccurrences(localTime);
  return <>
    <label className="text-sm font-medium">发生时间
      <input name="occurred_at" type="datetime-local" step="1" required className={historyFieldClass}
        value={localTime} onChange={event => setLocalTime(event.target.value)} />
    </label>
    {instants.length > 1 && <div>
      <label className="text-sm font-medium">UTC 偏移
        <select key={localTime} name="occurred_offset" required defaultValue="" className={historyFieldClass}>
          <option value="" disabled>选择发生时的偏移</option>
          {instants.map(({ iso, offset }) => <option key={iso} value={iso}>{offsetLabel(offset)}</option>)}
        </select>
      </label>
      <p className="mt-1 text-xs text-slate-600">时钟回拨时此时间出现两次，请选择当时的 UTC 偏移。</p>
    </div>}
  </>;
}

type SharedProps = {
  api: ReturnType<typeof createApiClient>;
  token: string;
  manager: boolean;
  onSessionExpired: () => void;
};

function MissingDetail({ api, token, manager, onSessionExpired, id, locationId, onClose, onDenied }: SharedProps & {
  id: string; locationId: string; onClose: () => void; onDenied: () => void;
}) {
  const [detail, setDetail] = useState<MissingScanDetail | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let current = true;
    void api.getMissingScanDetail(token, id).then((item) => {
      if (!current) return;
      if (item.location_id !== locationId || item.adjustment_id !== id) onDenied();
      else setDetail(item);
    }).catch((failure: unknown) => {
      if (failure instanceof ApiError && (failure.status === 403 || failure.status === 404)) { onDenied(); return; }
      if (!current) return;
      if (failure instanceof ApiError && failure.status === 401) onSessionExpired();
      else setError('无法读取补录详情，请重新打开。');
    });
    return () => { current = false; };
  }, [api, id, locationId, onDenied, onSessionExpired, token]);

  return <HistoryDetail title="补录详情" onClose={onClose}>
    {error ? <p role="alert" className="mt-3 text-sm text-red-700">{error}</p> : !detail ? <p role="status" className="mt-3 text-sm">正在加载补录详情…</p> : <>
      <p className="mt-3 text-sm">人工补录 · {scanActionLabel(detail.effective_action)} · <HistoryTime value={detail.occurred_at} /></p>
      {manager && <AdjustmentEvidence evidence={detail} />}
    </>}
  </HistoryDetail>;
}

export function MissingScanHistory({ api, token, manager, onSessionExpired, location, people, writable, attempts, onHistoryChanged, onAccessDenied }: SharedProps & {
  location: LocationItem | undefined;
  people: PersonMapping[];
  writable: boolean;
  attempts: AdjustmentAttempts;
  onHistoryChanged: () => void;
  onAccessDenied: () => void;
}) {
  const locationId = location?.location_id;
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [cursors, setCursors] = useState<Array<string | null>>([null]);
  const [page, setPage] = useState(0);
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ request: string; rows: MissingScanItem[]; nextCursor: string | null; error: string }>();
  const [detailId, setDetailId] = useState('');
  const [editing, setEditing] = useState(false);
  const [notice, setNotice] = useState('');
  const cursor = cursors[page];
  const occurredFrom = localDayBoundary(from);
  const occurredBefore = localDayBoundary(to, true);
  const dateError = (from && !occurredFrom) || (to && !occurredBefore) ? '请选择有效的发生日期。'
    : from && to && from > to ? '发生起始日期不能晚于结束日期' : '';
  const request = JSON.stringify([locationId, from, to, cursor, revision]);
  const visible = result?.request === request ? result : undefined;
  const loading = Boolean(locationId && !dateError && !visible);
  const scope = `manual:${locationId}`;
  const canInsert = Boolean(manager && writable && location?.is_active && visible && !visible.error);
  const eligiblePeople = people.filter(person => person.is_active);

  useEffect(() => {
    if (!locationId || dateError) return;
    let current = true;
    void api.getMissingScans(token, locationId, {
      occurredFrom, occurredBefore, cursor,
    }).then(response => {
      if (!current) return;
      setResult({ request, rows: response.items.filter(item => item.location_id === locationId), nextCursor: response.next_cursor, error: '' });
    }).catch((failure: unknown) => {
      if (failure instanceof ApiError && (failure.status === 403 || failure.status === 404)) { onAccessDenied(); return; }
      if (!current) return;
      if (failure instanceof ApiError && failure.status === 401) { onSessionExpired(); return; }
      setResult({ request, rows: [], nextCursor: null, error: '无法加载补录记录，请刷新重试。' });
    });
    return () => { current = false; };
  }, [api, cursor, dateError, locationId, occurredBefore, occurredFrom, onAccessDenied, onSessionExpired, request, token]);

  function resetPage() {
    setCursors([null]);
    setPage(0);
    setDetailId('');
  }

  return <>
    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-4 py-3">
      <h2 className="font-semibold">漏扫补录</h2>
      <div className="flex flex-wrap gap-2">
        {manager && (canInsert || attempts.has(scope)) && !editing && <button type="button" className={historyButtonClass}
          onClick={() => { setDetailId(''); setNotice(''); setEditing(true); }}>{attempts.has(scope) ? '查看上次补录提交' : '新增补录'}</button>}
        <button type="button" className={historyButtonClass} disabled={!locationId || loading || Boolean(dateError)}
          onClick={() => { setDetailId(''); setRevision(value => value + 1); }}>刷新补录</button>
      </div>
    </div>
    <div className="grid gap-3 border-b border-slate-200 px-4 py-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
      <label className="text-sm font-medium">发生起始日期
        <input type="date" className={historyFieldClass} value={from} onChange={event => { setFrom(event.target.value); resetPage(); }} />
      </label>
      <label className="text-sm font-medium">发生结束日期
        <input type="date" className={historyFieldClass} value={to} onChange={event => { setTo(event.target.value); resetPage(); }} />
      </label>
      <button type="button" className={historyButtonClass} onClick={() => { setFrom(''); setTo(''); resetPage(); }}>清除筛选</button>
    </div>
    {(dateError || visible?.error) && <p role="alert" className="px-4 py-3 text-sm text-red-700">{dateError || visible?.error}</p>}
    {notice && <p role="status" className="px-4 py-3 text-sm">{notice}</p>}
    {editing && locationId && manager && <section aria-label="新增漏扫补录" className="border-b border-slate-200 bg-slate-50 px-4 py-4">
      <div className="flex items-center justify-between gap-3">
        <h3 className="font-semibold">新增漏扫补录</h3>
        <button type="button" className={historyButtonClass} onClick={() => setEditing(false)}>关闭补录表单</button>
      </div>
      <p className="mt-2 text-sm text-slate-600">按此设备的时区选择过去 7 天内的发生时间。</p>
      <ScanAdjustmentForm label="保存补录" enabled={canInsert && eligiblePeople.length > 0} attempts={attempts} scope={scope}
        prepare={(fields, key, form) => {
          const personCode = form.get('person_code');
          if (typeof personCode !== 'string' || !eligiblePeople.some(person => person.person_code === personCode)) return '请选择在当前地点启用的人员。';
          const localTime = form.get('occurred_at');
          const occurrences = typeof localTime === 'string' ? localOccurrences(localTime) : [];
          if (!occurrences.length) return '请填写此时区中有效的发生时间。';
          const occurredAt = occurrences.length === 1 ? occurrences[0].iso
            : occurrences.find(({ iso }) => iso === form.get('occurred_offset'))?.iso;
          if (!occurredAt) return '请选择发生时的 UTC 偏移。';
          return () => api.insertMissingScan(token, { ...fields, location_id: locationId, person_code: personCode, occurred_at: occurredAt }, key);
        }}
        onSaved={(receipt) => {
          setEditing(false);
          resetPage();
          setDetailId(receipt.adjustment_id);
          setNotice('已保存补录。请按发生日期查找。');
          setRevision(value => value + 1);
          onHistoryChanged();
        }}
        onRejected={(failure) => {
          if (failure.status === 401) onSessionExpired();
          else if (isHistoryDenied(failure)) onAccessDenied();
        }}>
        <label className="text-sm font-medium">补录人员
          <select name="person_code" required defaultValue="" className={historyFieldClass}>
            <option value="" disabled>{eligiblePeople.length ? '选择人员' : '当前地点无可补录人员'}</option>
            {eligiblePeople.map(person => <option key={person.person_code} value={person.person_code}>{person.person_name} / {person.person_code}</option>)}
          </select>
        </label>
        <OccurrenceField />
      </ScanAdjustmentForm>
    </section>}
    {detailId && locationId && <MissingDetail key={detailId} api={api} token={token} manager={manager} id={detailId}
      locationId={locationId} onClose={() => setDetailId('')} onSessionExpired={onSessionExpired} onDenied={onAccessDenied} />}
    {visible && !visible.error && visible.rows.length > 0 && <div className="overflow-x-auto">
      <table aria-label="补录记录" className="w-full text-left text-sm">
        <thead className="bg-slate-50 text-slate-600"><tr>
          {manager && <th className="px-4 py-3">人员名称</th>}
          <th className="px-4 py-3">动作</th><th className="px-4 py-3">发生时间</th><th className="px-4 py-3">详情</th>
        </tr></thead>
        <tbody>{visible.rows.map(item => <tr key={item.adjustment_id} className="border-t border-slate-100">
          {manager && <td className="px-4 py-3">{item.person_name}</td>}
          <td className="px-4 py-3">{scanActionLabel(item.effective_action)} <span className="text-xs text-slate-600">人工补录</span></td>
          <td className="px-4 py-3"><HistoryTime value={item.occurred_at} /></td>
          <td className="px-4 py-3"><button type="button" className={historyButtonClass} onClick={() => { setEditing(false); setDetailId(item.adjustment_id); }}>查看补录详情</button></td>
        </tr>)}</tbody>
      </table>
    </div>}
    {loading ? <p role="status" className="px-4 py-6 text-sm">正在加载补录记录…</p>
      : visible && !visible.error && !visible.rows.length && <p className="px-4 py-6 text-sm text-slate-500">暂无补录记录</p>}
    <div className="flex items-center justify-between gap-3 border-t border-slate-200 px-4 py-3 text-sm">
      <button type="button" className={historyButtonClass} disabled={loading || page === 0 || Boolean(visible?.error)} onClick={() => { setDetailId(''); setPage(value => value - 1); }}>上一页</button>
      <span>第 {page + 1} 页 · 每页最多 25 条</span>
      <button type="button" className={historyButtonClass} disabled={!visible?.nextCursor} onClick={() => {
        if (!visible?.nextCursor) return;
        setDetailId('');
        setCursors(value => [...value.slice(0, page + 1), visible.nextCursor]);
        setPage(value => value + 1);
      }}>下一页</button>
    </div>
  </>;
}
