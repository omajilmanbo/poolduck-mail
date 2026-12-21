'use client';

import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  LocationItem,
  PersonMapping,
  createApiClient,
} from '../../src/api/client';
import { managementError } from '../../src/codes/management-errors';
import { deletionDaysRemaining } from '../../src/deletion';
import PersonActionCodesDialog from './PersonActionCodesDialog';

export function canManagePeople(role: string) {
  return role === 'tenant_manager' || role === 'operator';
}

export default function PeoplePage() {
  const api = useMemo(() => createApiClient(), []);
  const [locations, setLocations] = useState<LocationItem[]>([]);
  const [locationId, setLocationId] = useState('');
  const [authorized, setAuthorized] = useState(false);

  useEffect(() => {
    Promise.all([api.getMe(), api.getLocations('cookie')])
      .then(([session, rows]) => {
        if (!canManagePeople(session.user.role)) {
          window.location.href = '/';
          return;
        }
        setAuthorized(true);
        setLocations(rows);
        const params = new URLSearchParams(window.location.search);
        const requestedLocation = params.get('location_id') ?? '';
        setLocationId(
          rows.some((row) => row.location_id === requestedLocation)
            ? requestedLocation
            : (rows[0]?.location_id ?? ''),
        );
      })
      .catch(() => {
        window.location.href = '/';
      });
  }, [api]);

  if (!authorized) {
    return <main className="min-h-screen bg-stone-100 p-6">権限を確認しています…</main>;
  }

  const locationActive = locations.find((row) => row.location_id === locationId)?.is_active ?? false;

  return (
    <main className="min-h-screen bg-stone-100 p-4 text-slate-950 sm:p-6">
      <div className="mx-auto grid max-w-5xl grid-cols-1 gap-5">
        <header className="flex items-center justify-between gap-4">
          <h1 className="text-2xl font-semibold">生徒名簿</h1>
          <a href="/" className="text-sm text-emerald-700">ホームに戻る</a>
        </header>
        <section className="rounded-md border bg-white p-4">
          <label className="text-sm font-medium">
            教室
            <select
              value={locationId}
              onChange={(event) => setLocationId(event.target.value)}
              className="ml-3 max-w-full rounded border px-3 py-2"
            >
              {locations.map((row) => (
                <option key={row.location_id} value={row.location_id}>
                  {row.location_name}{row.is_active ? '' : '（停止中）'}
                </option>
              ))}
            </select>
          </label>
        </section>
        <LocationPeople key={locationId} api={api} locationId={locationId} locationActive={locationActive} />
      </div>
    </main>
  );
}

type PersonEdit = {
  person: PersonMapping;
  status: 'loading' | 'ready' | 'failed';
};

function LocationPeople({ api, locationId, locationActive }: {
  api: ReturnType<typeof createApiClient>;
  locationId: string;
  locationActive: boolean;
}) {
  const [people, setPeople] = useState<PersonMapping[]>([]);
  const [editing, setEditing] = useState<PersonEdit | null>(null);
  const [personName, setPersonName] = useState('');
  const [email, setEmail] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [previewPersonCode, setPreviewPersonCode] = useState<string | null>(null);
  const editRequest = useRef(0);
  const formDisabled = busy || (editing !== null && editing.status !== 'ready');

  const reloadPeople = useCallback(async () => {
    if (!locationId) return;
    setPeople(await api.getPeople('cookie', locationId, true));
  }, [api, locationId]);

  useEffect(() => {
    void reloadPeople().catch((cause) => setError(managementError(cause, '生徒一覧を読み込めませんでした。')));
  }, [reloadPeople]);

  async function run(action: () => Promise<unknown>, success: string) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await action();
      await reloadPeople();
      setNotice(success);
    } catch (cause) {
      setError(managementError(cause));
    } finally {
      setBusy(false);
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!locationActive || formDisabled) return;

    const input = { person_name: personName, email };
    await run(async () => {
      if (editing) {
        await api.updatePerson(locationId, editing.person.person_id, input);
      } else {
        await api.createPerson(locationId, input);
      }
      reset();
    }, editing ? '生徒情報を更新しました。' : '生徒を追加しました。');
  }

  async function edit(person: PersonMapping) {
    const request = ++editRequest.current;
    setEditing({ person, status: 'loading' });
    setPersonName('');
    setEmail('');
    setError('');
    setNotice('');
    try {
      const detail = await api.getPerson(locationId, person.person_id);
      if (request !== editRequest.current) return;
      setPersonName(detail.person_name);
      setEmail(detail.email);
      setEditing({ person, status: 'ready' });
    } catch (cause) {
      if (request !== editRequest.current) return;
      setEditing({ person, status: 'failed' });
      setError(managementError(cause, '生徒情報を読み込めませんでした。'));
    }
  }

  function reset() {
    editRequest.current += 1;
    setEditing(null);
    setPersonName('');
    setEmail('');
    setError('');
  }

  return (
    <>
      <div className="space-y-5">
        {error ? <p role="alert" className="rounded-md bg-red-50 p-3 text-sm text-red-700">{error}</p> : null}
        {notice ? <p role="status" className="rounded-md bg-emerald-50 p-3 text-sm text-emerald-800">{notice}</p> : null}
        <form onSubmit={save} className="grid gap-3 rounded-md border bg-white p-4 md:grid-cols-3">
          {editing?.status === 'loading' ? (
            <p role="status" className="text-sm text-slate-600 md:col-span-3">
              {editing.person.person_name}さんの情報を読み込んでいます…
            </p>
          ) : null}
          <input
            aria-label="生徒名"
            disabled={formDisabled}
            required
            placeholder="生徒名"
            value={personName}
            onChange={(event) => setPersonName(event.target.value)}
            className="rounded border px-3 py-2"
          />
          <input
            aria-label="通知先メールアドレス"
            disabled={formDisabled}
            required
            type="email"
            placeholder="通知先メールアドレス"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            className="rounded border px-3 py-2"
          />
          <div className="flex gap-2">
            <button
              disabled={!locationActive || formDisabled}
              className="rounded bg-emerald-700 px-4 py-2 text-white disabled:bg-slate-400"
            >
              {editing ? '保存' : '生徒を追加'}
            </button>
            {editing?.status === 'failed' ? (
              <button type="button" disabled={busy} onClick={() => void edit(editing.person)} className="rounded border px-4 py-2">
                再試行
              </button>
            ) : null}
            {editing ? (
              <button type="button" disabled={busy} onClick={reset} className="rounded border px-4 py-2">
                キャンセル
              </button>
            ) : null}
          </div>
        </form>
        <section className="overflow-x-auto rounded-md border bg-white">
          <table className="w-full min-w-[860px] text-left text-sm">
            <thead className="bg-slate-50">
              <tr>
                <th className="p-3">生徒名</th>
                <th className="p-3">生徒コード</th>
                <th className="p-3">通知先メールアドレス</th>
                <th className="p-3">状態</th>
                <th className="p-3">操作</th>
              </tr>
            </thead>
            <tbody>
              {people.map((person) => {
                const pendingDeletion = person.deletion_status === 'scheduled';
                const remaining = deletionDaysRemaining(person.purge_after);
                return (
                  <tr key={person.person_id} className="border-t">
                    <td className="p-3">{person.person_name}</td>
                    <td className="p-3 font-mono">{person.person_code}</td>
                    <td className="p-3">{person.email_masked}</td>
                    <td className="p-3">
                      {pendingDeletion
                        ? `削除予定（残り${remaining}日）`
                        : person.is_active ? '有効' : '停止中'}
                      {pendingDeletion && person.purge_after ? (
                        <span className="mt-1 block text-xs text-slate-500">
                          完全削除予定日時：{new Date(person.purge_after).toLocaleString('ja-JP')}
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
                              () => api.restorePerson(locationId, person.person_id),
                              '生徒情報を削除前の状態に戻しました。',
                            )}
                          >
                            復元
                          </button>
                        </div>
                      ) : (
                        <div className="flex flex-wrap gap-3">
                          <button
                            disabled={busy}
                            onClick={() => setPreviewPersonCode(person.person_code ?? '')}
                            className="text-sky-700 disabled:text-slate-400"
                          >
                            入退室コードを表示
                          </button>
                          <button
                            disabled={busy}
                            onClick={() => void edit(person)}
                            className="text-emerald-700 disabled:text-slate-400"
                          >
                            編集
                          </button>
                          {person.is_active ? (
                            <button
                              disabled={busy}
                              className="text-amber-700 disabled:text-slate-400"
                              onClick={() => {
                                if (window.confirm('この生徒の登録を一時停止しますか？入退室コードが使えなくなります。これまでの履歴は残ります。')) {
                                  void run(
                                    () => api.deactivatePerson(locationId, person.person_id),
                                    '生徒の登録を一時停止しました。',
                                  );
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
                                if (window.confirm('この生徒の登録を再開しますか？入退室コードが再び使えるようになります。')) {
                                  void run(
                                    () => api.reactivatePerson(locationId, person.person_id),
                                    '生徒の登録を再開しました。',
                                  );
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
                              if (window.confirm('この生徒を名簿から削除しますか？入退室コードはすぐに使えなくなります。14日以内は復元できますが、期限を過ぎると氏名とメールアドレスが消去され、復元できなくなります。')) {
                                void run(
                                  () => api.schedulePersonDeletion(locationId, person.person_id),
                                  '生徒を名簿から削除しました。14日以内は復元できます。',
                                );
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
      {previewPersonCode !== null ? (
        <PersonActionCodesDialog
          personCode={previewPersonCode}
          onClose={() => setPreviewPersonCode(null)}
        />
      ) : null}
    </>
  );
}
