import { useEffect, useRef, useState } from 'react';
import {
  ApiError, type BulkLocation, type BulkMailContent, type BulkRecordPerson, type BulkRecords,
  type createApiClient,
} from '../../src/api/client';

type Api = ReturnType<typeof createApiClient>;
type Detail = { locations: BulkLocation<BulkRecordPerson>[] } | BulkMailContent;
type RecordAccess = { api: Api; onDenied: () => void };
type DetailProps = RecordAccess & { id: string; kind: 'recipients' | 'content' };
const japanDate = new Intl.DateTimeFormat('ja-JP', { dateStyle: 'long', timeZone: 'Asia/Tokyo' });

function scopeDenied(error: unknown) {
  return error instanceof ApiError && [401, 403, 404, 410].includes(error.status);
}

function RecordDetail({ api, id, kind, onDenied }: DetailProps) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    const request = kind === 'recipients' ? api.getBulkRecordRecipients(id) : api.getBulkRecordContent(id);
    void request.then((value) => { if (active) setDetail(value); }).catch((error) => {
      if (!active) return;
      if (scopeDenied(error)) onDenied();
      else setFailed(true);
    });
    return () => { active = false; };
  }, [api, id, kind, onDenied]);
  if (failed) return <p role="alert">読み込めませんでした。一度閉じて開き直してください。</p>;
  if (!detail) return <p role="status">読み込んでいます…</p>;
  if ('locations' in detail) return (
    <div className="mt-2 space-y-3">
      {detail.locations.map((place) => (
        <div key={place.id}>
          <p className="font-semibold">{place.name}</p>
          <ul>{place.people.map((person) => (
            <li key={person.id} className="mt-1">
              <span>{person.name}</span>{' '}<span className="break-all text-slate-600">{person.email_masked}</span>
              {person.shared && <span className="ml-1 text-slate-600">（共有アドレスには1通のみ送信）</span>}
            </li>
          ))}</ul>
        </div>
      ))}
    </div>
  );
  return (
    <div className="mt-2 space-y-2 whitespace-pre-wrap break-words">
      <p className="font-semibold">{detail.subject}</p><p>{detail.body}</p>
    </div>
  );
}

function DetailCell(props: DetailProps) {
  const [open, setOpen] = useState(false);
  return (
    <td className="p-3 align-top">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="font-medium text-emerald-800 hover:underline">
        {props.kind === 'recipients' ? '宛先' : 'メール内容'} <span aria-hidden>{open ? '▴' : '▾'}</span>
      </button>
      {open && <RecordDetail {...props} />}
    </td>
  );
}

export default function SendingRecords({ api, initial, recentId, onDenied }: RecordAccess & { initial: BulkRecords; recentId?: string }) {
  const [page, setPage] = useState(initial);
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [stopping, setStopping] = useState(false);
  const [lastStopped, setLastStopped] = useState<string | null>(null);
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  async function changePage(next: (string | undefined)[]) {
    setLoading(true);
    setError('');
    try {
      const result = await api.getBulkRecords(next.at(-1));
      if (!active.current) return;
      setPage(result);
      setCursors(next);
    } catch (error) {
      if (!active.current) return;
      if (scopeDenied(error)) onDenied();
      else setError('送信履歴を読み込めませんでした。もう一度お試しください。');
    } finally {
      if (active.current) setLoading(false);
    }
  }
  async function stopBatch(id: string) {
    if (loading || stopping) return;
    setStopping(true);
    setError('');
    try {
      await api.stopBulkMail(id);
      if (!active.current) return;
      setLastStopped(id);
      // A successful stop is idempotent. Hide its action even if the following read fails.
      setPage(current => ({ ...current, records: current.records.map(record =>
        record.id === id ? { ...record, can_stop: false } : record) }));
      await changePage(cursors);
    } catch (cause) {
      if (!active.current) return;
      if (scopeDenied(cause)) onDenied();
      else setError('停止したかどうかを確認できませんでした。もう一度お試しください。');
    } finally {
      if (active.current) setStopping(false);
    }
  }
  const stopButton = (id: string) => (
    <button type="button" disabled={loading || stopping} onClick={() => void stopBatch(id)}
      className="rounded border border-slate-300 px-2.5 py-1 text-sm disabled:opacity-50">未送信分を停止</button>
  );
  const recent = page.records.find(record => record.id === recentId);
  const stoppedMessage = '未送信分の停止を依頼しました。すでに受け付けられたメールは取り消せません。';
  return (
    <>
    {recentId && (
      <div className="flex flex-wrap items-center gap-3 rounded border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-900">
        <p role="status">{lastStopped === recentId ? stoppedMessage : '一斉メールの送信を受け付けました。'}</p>
        {recent?.can_stop === true && stopButton(recent.id)}
      </div>
    )}
    <section className="rounded-lg border border-slate-200 bg-white p-5" aria-labelledby="bulk-history">
      <h2 className="text-lg font-semibold" id="bulk-history">送信履歴</h2>
      {page.records.length > 0 ? (
        <table aria-labelledby="bulk-history" className="mt-4 w-full table-fixed border-collapse text-left text-sm">
          <thead className="bg-stone-50 text-slate-600"><tr>
            <th scope="col" className="p-3">日付</th><th scope="col" className="p-3">宛先</th><th scope="col" className="p-3">メール内容</th>
          </tr></thead>
          <tbody>{!loading && page.records.map((record) => (
            <tr key={record.id} className="border-t">
              <td className="p-3 align-top">
                <time dateTime={record.created_at}>{japanDate.format(new Date(record.created_at))}</time>
                {record.can_stop === true && record.id !== recentId && <div className="mt-2">{stopButton(record.id)}</div>}
                {record.id === lastStopped && record.id !== recentId && <p role="status" className="mt-2 text-emerald-800">{stoppedMessage}</p>}
              </td>
              <DetailCell api={api} id={record.id} kind="recipients" onDenied={onDenied} />
              <DetailCell api={api} id={record.id} kind="content" onDenied={onDenied} />
            </tr>
          ))}</tbody>
        </table>
      ) : <p className="mt-3 text-sm text-slate-600">送信履歴はありません。</p>}
      {loading && <p role="status" className="mt-2 text-sm">送信履歴を読み込んでいます…</p>}
      {error && <p role="alert" className="mt-2 text-sm text-red-700">{error}</p>}
      {(cursors.length > 1 || page.next_cursor) && (
        <nav aria-label="送信履歴のページ切り替え" className="mt-4 flex justify-end gap-3 text-sm">
          <button disabled={loading || stopping || cursors.length === 1} onClick={() => void changePage(cursors.slice(0, -1))} className="rounded border px-3 py-2 disabled:opacity-50">前のページ</button>
          <button disabled={loading || stopping || !page.next_cursor} onClick={() => { if (page.next_cursor) void changePage([...cursors, page.next_cursor]); }} className="rounded border px-3 py-2 disabled:opacity-50">次のページ</button>
        </nav>
      )}
    </section>
    </>
  );
}
