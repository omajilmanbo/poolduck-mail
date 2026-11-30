import { useEffect, useState } from 'react';
import {
  ApiError, type BulkLocation, type BulkMailContent, type BulkRecordPerson, type BulkRecords,
  type createApiClient,
} from '../../src/api/client';

type Api = ReturnType<typeof createApiClient>;
type Detail = { locations: BulkLocation<BulkRecordPerson>[] } | BulkMailContent;
type RecordAccess = { api: Api; onDenied: () => void };
type DetailProps = RecordAccess & { id: string; kind: 'recipients' | 'content' };
const japanDate = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'long', timeZone: 'Asia/Tokyo' });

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
  if (failed) return <p role="alert">加载失败，请收起后重试。</p>;
  if (!detail) return <p role="status">正在加载…</p>;
  if ('locations' in detail) return (
    <div className="mt-2 space-y-3">
      {detail.locations.map((place) => (
        <div key={place.id}>
          <p className="font-semibold">{place.name}</p>
          <ul>{place.people.map((person) => (
            <li key={person.id} className="mt-1">
              <span>{person.name}</span>{' '}<span className="break-all text-slate-600">{person.email_masked}</span>
              {person.shared && <span className="ml-1 text-slate-600">（共享地址，合并投递）</span>}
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
        {props.kind === 'recipients' ? '收件人' : '邮件内容'} <span aria-hidden>{open ? '▴' : '▾'}</span>
      </button>
      {open && <RecordDetail {...props} />}
    </td>
  );
}

export default function SendingRecords({ api, initial, onDenied }: RecordAccess & { initial: BulkRecords }) {
  const [page, setPage] = useState(initial);
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  async function changePage(next: (string | undefined)[]) {
    setLoading(true);
    setError('');
    try {
      const result = await api.getBulkRecords(next.at(-1));
      setPage(result);
      setCursors(next);
    } catch (error) {
      if (scopeDenied(error)) onDenied();
      else setError('记录加载失败，请重试。');
    } finally {
      setLoading(false);
    }
  }
  return (
    <section className="rounded-lg border border-slate-200 bg-white p-5" aria-labelledby="bulk-history">
      <h2 className="text-lg font-semibold" id="bulk-history">发送记录</h2>
      {page.records.length > 0 ? (
        <table aria-labelledby="bulk-history" className="mt-4 w-full table-fixed border-collapse text-left text-sm">
          <thead className="bg-stone-50 text-slate-600"><tr>
            <th scope="col" className="p-3">日期</th><th scope="col" className="p-3">收件人</th><th scope="col" className="p-3">邮件内容</th>
          </tr></thead>
          <tbody>{!loading && page.records.map((record) => (
            <tr key={record.id} className="border-t">
              <td className="p-3 align-top"><time dateTime={record.created_at}>{japanDate.format(new Date(record.created_at))}</time></td>
              <DetailCell api={api} id={record.id} kind="recipients" onDenied={onDenied} />
              <DetailCell api={api} id={record.id} kind="content" onDenied={onDenied} />
            </tr>
          ))}</tbody>
        </table>
      ) : <p className="mt-3 text-sm text-slate-600">暂无发送记录。</p>}
      {loading && <p role="status" className="mt-2 text-sm">正在加载记录…</p>}
      {error && <p role="alert" className="mt-2 text-sm text-red-700">{error}</p>}
      {(cursors.length > 1 || page.next_cursor) && (
        <nav aria-label="发送记录分页" className="mt-4 flex justify-end gap-3 text-sm">
          <button disabled={loading || cursors.length === 1} onClick={() => void changePage(cursors.slice(0, -1))} className="rounded border px-3 py-2 disabled:opacity-50">上一页</button>
          <button disabled={loading || !page.next_cursor} onClick={() => { if (page.next_cursor) void changePage([...cursors, page.next_cursor]); }} className="rounded border px-3 py-2 disabled:opacity-50">下一页</button>
        </nav>
      )}
    </section>
  );
}
