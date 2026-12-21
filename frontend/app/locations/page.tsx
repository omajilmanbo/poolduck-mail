'use client';

import { FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { LocationItem, createApiClient } from '../../src/api/client';
import { managementError } from '../../src/codes/management-errors';
import { deletionDaysRemaining } from '../../src/deletion';

export function canManageLocations(role: string) {
  return role === 'tenant_manager';
}

export default function LocationsPage() {
  const api = useMemo(() => createApiClient(), []);
  const [rows, setRows] = useState<LocationItem[]>([]);
  const [name, setName] = useState('');
  const [editing, setEditing] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [authorized, setAuthorized] = useState(false);
  const [busy, setBusy] = useState(false);
  const reload = useCallback(
    () => api.getLocations('cookie', true).then(setRows),
    [api],
  );

  useEffect(() => {
    api
      .getMe()
      .then(({ user }) => {
        if (!canManageLocations(user.role)) {
          window.location.href = '/';
          return;
        }
        setAuthorized(true);
        void reload().catch((cause) => setError(managementError(cause, '教室一覧を読み込めませんでした。')));
      })
      .catch(() => {
        window.location.href = '/';
      });
  }, [api, reload]);

  async function run(action: () => Promise<unknown>, success: string) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await action();
      await reload();
      setNotice(success);
    } catch (cause) {
      setError(managementError(cause));
    } finally {
      setBusy(false);
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    await run(async () => {
      if (editing) await api.updateLocation(editing, { location_name: name });
      else await api.createLocation({ location_name: name });
      setEditing('');
      setName('');
    }, editing ? '教室名を更新しました。' : '教室を追加しました。');
  }

  if (!authorized) {
    return <main className="min-h-screen bg-stone-100 p-6">権限を確認しています…</main>;
  }

  return (
    <main className="min-h-screen bg-stone-100 p-4 sm:p-6">
      <div className="mx-auto max-w-5xl space-y-5">
        <header className="flex items-center justify-between gap-4">
          <h1 className="text-2xl font-semibold">教室管理</h1>
          <a href="/" className="text-sm text-emerald-700">ホームに戻る</a>
        </header>
        {error ? <p role="alert" className="rounded bg-red-50 p-3 text-red-700">{error}</p> : null}
        {notice ? <p role="status" className="rounded bg-emerald-50 p-3 text-emerald-800">{notice}</p> : null}
        <form onSubmit={save} className="grid gap-3 rounded border bg-white p-4 md:grid-cols-2">
          <input
            required
            aria-label="教室名"
            placeholder="教室名"
            value={name}
            onChange={(event) => setName(event.target.value)}
            className="rounded border px-3 py-2"
          />
          <button disabled={busy} className="rounded bg-emerald-700 px-4 py-2 text-white disabled:bg-slate-400">
            {editing ? '保存' : '教室を追加'}
          </button>
        </form>
        <section className="overflow-x-auto rounded border bg-white">
          <table className="w-full min-w-[760px] text-left text-sm">
            <thead>
              <tr>
                <th className="p-3">教室コード</th>
                <th className="p-3">教室名</th>
                <th className="p-3">状態</th>
                <th className="p-3">操作</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const pendingDeletion = row.deletion_status === 'scheduled';
                const remaining = deletionDaysRemaining(row.purge_after);
                return (
                  <tr className="border-t" key={row.location_id}>
                    <td className="p-3 font-mono">{row.location_code}</td>
                    <td className="p-3">{row.location_name}</td>
                    <td className="p-3">
                      {pendingDeletion
                        ? `削除予定（残り${remaining}日）`
                        : row.is_active ? '有効' : '停止中'}
                      {pendingDeletion && row.purge_after ? (
                        <span className="mt-1 block text-xs text-slate-500">
                          完全削除予定日時：{new Date(row.purge_after).toLocaleString('ja-JP')}
                        </span>
                      ) : null}
                    </td>
                    <td className="p-3">
                      {pendingDeletion ? (
                        <div className="flex items-center gap-3">
                          <span className="text-red-700">完全削除まであと{remaining}日</span>
                          <button
                            disabled={busy || remaining === 0}
                            className="text-emerald-700 disabled:text-slate-400"
                            onClick={() => void run(
                              () => api.restoreLocation(row.location_id),
                              '教室を削除前の状態に復元しました。',
                            )}
                          >
                            復元
                          </button>
                        </div>
                      ) : (
                        <div className="flex flex-wrap gap-3">
                          <button
                            disabled={busy}
                            className="text-emerald-700 disabled:text-slate-400"
                            onClick={() => {
                              setEditing(row.location_id);
                              setName(row.location_name);
                            }}
                          >
                            編集
                          </button>
                          {row.is_active ? (
                            <button
                              disabled={busy}
                              className="text-amber-700 disabled:text-slate-400"
                              onClick={() => {
                                if (window.confirm('この教室を停止しますか？スキャンや生徒情報の登録・変更ができなくなります。これまでの履歴は残ります。教室を停止しても、通知メールの送信を取り消せるとは限りません。誤ってスキャンした場合は、取消期間内に「スキャンと送信を取り消す」を押してください。')) {
                                  void run(() => api.deactivateLocation(row.location_id), '教室の利用を停止しました。');
                                }
                              }}
                            >
                              停止
                            </button>
                          ) : (
                            <button
                              disabled={busy}
                              className="text-emerald-700 disabled:text-slate-400"
                              onClick={() => {
                                if (window.confirm('この教室の利用を再開しますか？スキャンや生徒情報の登録・変更が再びできるようになります。')) {
                                  void run(() => api.reactivateLocation(row.location_id), '教室の利用を再開しました。');
                                }
                              }}
                            >
                              再開
                            </button>
                          )}
                          <button
                            disabled={busy}
                            className="text-red-700 disabled:text-slate-400"
                            onClick={() => {
                              if (window.confirm('この教室を削除しますか？教室と所属する生徒の登録はすぐに停止されます。14日以内は復元できますが、期限を過ぎると登録情報が消去され、復元できなくなります。')) {
                                void run(() => api.scheduleLocationDeletion(row.location_id), '教室を削除しました。14日以内は復元できます。');
                              }
                            }}
                          >
                            削除
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </section>
      </div>
    </main>
  );
}
