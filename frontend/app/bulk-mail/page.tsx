'use client';

import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ApiError, createApiClient, isSendAllowed, type BulkLocation, type BulkRecipient, type BulkMailContent,
  type BulkMailPreview, type BulkRecords,
} from '../../src/api/client';
import ConfirmationDialog from './ConfirmationDialog';
import RecipientTree from './RecipientTree';
import SendingRecords from './SendingRecords';

type Workspace = {
  revision: number;
  owner: string;
  locations: BulkLocation[];
  records: BulkRecords;
  canSend: boolean;
};
type Draft = BulkMailContent & { owner: string; selected: Map<string, string>; selectionChanged: boolean };
type Preview = { owner: string; value: BulkMailPreview; personIds: string[] };
type Submission = { owner: string; id: string; locationIds: string[] };
const lineBreak = /[\r\n\u2028\u2029]/u;

function emptyDraft(owner: string): Draft {
  return { owner, subject: '', body: '', selected: new Map(), selectionChanged: false };
}

export default function BulkMailPage() {
  const api = useMemo(() => createApiClient(), []);
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [draft, setDraft] = useState(() => emptyDraft(''));
  const [preview, setPreview] = useState<Preview | null>(null);
  const [action, setAction] = useState<'preview' | 'confirm' | null>(null);
  const [loadError, setLoadError] = useState('');
  const [subscriptionDeniedFor, setSubscriptionDeniedFor] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [submission, setSubmission] = useState<Submission | null>(null);
  const generation = useRef(0);
  const confirming = useRef(false);

  const reload = useCallback(async () => {
    const revision = ++generation.current;
    setWorkspace(null);
    setAction(null);
    setLoadError('');
    try {
      const { user } = await api.getMe();
      if (revision !== generation.current) return;
      if (user.must_change_password) {
        window.location.assign('/change-password');
        return;
      }
      if (user.role !== 'operator' && user.role !== 'tenant_manager') {
        setDraft(emptyDraft(''));
        setPreview(null);
        setLoadError('このユーザーには一斉メールを利用する権限がありません。');
        return;
      }
      const owner = JSON.stringify([user.tenant_code, user.user_id, user.role]);
      setSubscriptionDeniedFor((current) => current === owner ? current : null);
      const availability = await api.getBulkMailAvailability();
      if (revision !== generation.current) return;
      if (availability?.available !== true) {
        setDraft(emptyDraft(''));
        setPreview(null);
        setLoadError('この環境では一斉メールを利用できません。');
        return;
      }
      const [{ locations }, records, license] = await Promise.all([
        api.getBulkRecipients(), api.getBulkRecords(), api.getLicense('cookie-session'),
      ]);
      if (revision !== generation.current) return;
      const valid = new Map(locations.flatMap(place =>
        place.people.filter(p => p.eligibility === 'eligible').map(p => [p.id, p.selection_key] as const)));
      const validLocations = new Set(locations.map((place) => place.id));
      const canSend = isSendAllowed(license);
      setDraft((current) => {
        if (current.owner !== owner) return emptyDraft(owner);
        const selected = new Map([...current.selected].filter(([id, key]) => valid.get(id) === key));
        return { ...current, selected, selectionChanged: current.selectionChanged || selected.size !== current.selected.size };
      });
      setPreview((current) => current?.owner === owner && canSend
        && current.personIds.every((id, index) => valid.get(id) === current.value.selection_keys[index])
        && current.value.locations.every((old) => locations.some((place) => place.id === old.id && place.name === old.name))
        ? current : null);
      setSubmission((current) => current?.owner === owner && current.locationIds.every((id) => validLocations.has(id)) ? current : null);
      setWorkspace({ revision, owner, locations, records, canSend });
    } catch (cause) {
      if (revision !== generation.current) return;
      setPreview(null);
      if (cause instanceof ApiError && [401, 403].includes(cause.status)) {
        setDraft(emptyDraft(''));
        setLoadError('ログインの有効期限が切れたか、一斉メールの利用権限がありません。スキャン画面に戻ってください。');
      } else setLoadError('一斉メールの画面を読み込めませんでした。もう一度お試しください。');
    }
  }, [api]);

  useEffect(() => {
    void reload();
    // Another tab can change the tenant session or the operator's accessible locations.
    const focus = () => { if (!confirming.current && document.visibilityState !== 'hidden') void reload(); };
    const restore = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      confirming.current = false;
      setDraft(emptyDraft(''));
      setPreview(null);
      setSubmission(null);
      setError('');
      setSubscriptionDeniedFor(null);
      void reload();
    };
    window.addEventListener('focus', focus);
    document.addEventListener('visibilitychange', focus);
    window.addEventListener('pageshow', restore);
    return () => {
      generation.current += 1;
      window.removeEventListener('focus', focus);
      document.removeEventListener('visibilitychange', focus);
      window.removeEventListener('pageshow', restore);
    };
  }, [reload]);

  const scopeChanged = useCallback(() => {
    setPreview(null);
    setSubmission(null);
    setError('利用できる教室または送信先が変更されました。宛先を見直し、もう一度「送信内容を確認」を押してください。');
    void reload();
  }, [reload]);

  function selectPeople(people: BulkRecipient[], checked: boolean) {
    setDraft((current) => {
      const selected = new Map(current.selected);
      for (const person of people) {
        if (checked && person.eligibility === 'eligible') selected.set(person.id, person.selection_key);
        else selected.delete(person.id);
      }
      return { ...current, selected };
    });
  }

  function subscriptionDenied(owner: string) {
    setSubscriptionDeniedFor(owner);
    setPreview(null);
    setError('');
    void reload();
  }

  const titleError = lineBreak.test(draft.subject) ? '件名は1行で入力してください。'
    : [...draft.subject].length > 255 ? '件名は255文字以内で入力してください。' : '';
  const bulkSendDenied = workspace?.owner === subscriptionDeniedFor;
  const ready = workspace?.canSend && !bulkSendDenied && draft.selected.size > 0 && draft.subject.trim() && draft.body.trim() && !titleError;
  async function review(event: FormEvent) {
    event.preventDefault();
    if (!ready || !workspace || action || preview) return;
    const revision = generation.current;
    const personIds = [...draft.selected.keys()];
    setAction('preview');
    setError('');
    setSubmission(null);
    setDraft({ ...draft, selectionChanged: false });
    try {
      const value = await api.previewBulkMail({ person_ids: personIds, subject: draft.subject, body: draft.body });
      if (revision !== generation.current) return;
      if (value.selection_keys?.length !== personIds.length ||
        !personIds.every((id, i) => draft.selected.get(id) === value.selection_keys[i])) {
        scopeChanged();
        return;
      }
      setPreview({ owner: workspace.owner, value, personIds });
    } catch (cause) {
      if (revision !== generation.current) return;
      if (cause instanceof ApiError && cause.code === 'SUBSCRIPTION_NOT_SENDABLE') subscriptionDenied(workspace.owner);
      else if (cause instanceof ApiError && cause.code === 'BULK_ADDRESS_CONFLICT') {
        setError('大文字と小文字だけが異なるメールアドレスには同時に送信できません。生徒名簿で通知先を確認し、宛先を選び直してください。');
      }
      else if (cause instanceof ApiError && [401, 403, 404, 409, 410].includes(cause.status)) scopeChanged();
      else if (cause instanceof ApiError && [400, 413, 422].includes(cause.status)) setError('件名、本文、選択人数を確認してください。文章が長い場合は短くしてから、もう一度「送信内容を確認」を押してください。');
      else setError('送信内容を表示できませんでした。もう一度「送信内容を確認」を押してください。');
    } finally {
      if (revision === generation.current) setAction(null);
    }
  }

  async function confirm() {
    if (!preview || !workspace || confirming.current) return;
    confirming.current = true;
    const revision = generation.current;
    setAction('confirm');
    setError('');
    try {
      const { id } = await api.confirmBulkMail(preview.value.preview_id);
      if (revision !== generation.current) return;
      setPreview(null);
      setDraft(emptyDraft(workspace.owner));
      setSubmission({ owner: workspace.owner, id, locationIds: preview.value.locations.map((place) => place.id) });
      void reload();
    } catch (cause) {
      if (revision !== generation.current) return;
      if (cause instanceof ApiError && cause.code === 'SUBSCRIPTION_NOT_SENDABLE') subscriptionDenied(workspace.owner);
      else if (cause instanceof ApiError && (['BULK_SELECTION_CHANGED', 'BULK_ADDRESS_CONFLICT'].includes(cause.code ?? '')
        || [400, 401, 403, 404, 410, 422].includes(cause.status))) scopeChanged();
      else setError('送信依頼の結果を確認できませんでした。この画面で同じ依頼をもう一度送信できます。');
    } finally {
      confirming.current = false;
      if (revision === generation.current) setAction(null);
    }
  }

  return (
    <main className="min-h-screen bg-stone-100 px-4 py-6 text-slate-950 sm:px-6">
      <div className="mx-auto max-w-6xl space-y-5">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-2xl font-semibold">一斉メール</h1>
          <a href="/" className="text-sm font-medium text-emerald-800 hover:underline">スキャン画面に戻る</a>
        </header>
        {!workspace ? loadError ? (
          <div className="rounded border bg-white p-4">
            <p role="alert">{loadError}</p>
            <button type="button" onClick={() => void reload()} className="mt-3 rounded border px-3 py-1.5">再試行</button>
          </div>
        ) : <p role="status">一斉メールの画面を読み込んでいます…</p> : (
          <>
            <form onSubmit={review}>
              <fieldset disabled={Boolean(action || preview)} className="grid min-w-0 gap-4 md:grid-cols-2">
                <RecipientTree locations={workspace.locations} selected={draft.selected} onSelect={selectPeople} />
                <section aria-labelledby="bulk-write" className="min-w-0 space-y-4 rounded-lg border border-slate-200 bg-white p-5">
                  <h2 id="bulk-write" className="text-lg font-semibold">メール内容</h2>
                  <div>
                    <label htmlFor="bulk-subject" className="font-medium">件名</label>
                    <p id="subject-help" className="mb-2 mt-1 text-sm text-slate-600">件名は1行で入力してください。例「金曜日の授業開始時刻の変更」</p>
                    <input id="bulk-subject" aria-describedby="subject-help" required value={draft.subject}
                      aria-invalid={Boolean(titleError)} onChange={(e) => { setDraft({ ...draft, subject: e.target.value }); setError(''); }}
                      onPaste={(e) => {
                        if (lineBreak.test(e.clipboardData.getData('text/plain'))) {
                          e.preventDefault();
                          setError('件名は1行で入力してください。');
                        }
                      }}
                      className="w-full rounded border border-slate-300 px-3 py-2" />
                    {titleError && <p role="alert" className="mt-1 text-sm text-red-700">{titleError}</p>}
                  </div>
                  <div>
                    <label htmlFor="bulk-body" className="font-medium">本文</label>
                    <p id="body-help" className="mb-2 mt-1 text-sm text-slate-600">本文は改行できます。例「今週金曜日の授業は、いつもより30分遅い18時30分に始まります。」</p>
                    <textarea id="bulk-body" aria-describedby="body-help" rows={6} required value={draft.body}
                      onChange={(e) => setDraft({ ...draft, body: e.target.value })} className="w-full rounded border border-slate-300 px-3 py-2" />
                  </div>
                </section>
              </fieldset>
              <div className="mt-4 flex flex-wrap items-center justify-end gap-3">
                {bulkSendDenied ? (
                  <p role="alert" className="text-sm text-slate-700">契約開始前または送信停止中です。契約が有効になってから、この画面を開き直してください。送信履歴は引き続き確認できます。</p>
                ) : !workspace.canSend && <p className="text-sm text-slate-600">現在の契約ではメールを送信できません。</p>}
                <button type="submit" disabled={!ready || Boolean(action || preview)}
                  className="rounded-md bg-emerald-700 px-5 py-2.5 font-semibold text-white hover:bg-emerald-800 disabled:cursor-not-allowed disabled:bg-slate-400">
                  {action === 'preview' ? '送信内容を準備しています…' : '送信内容を確認'}
                </button>
              </div>
            </form>
            {!preview && (error || draft.selectionChanged) && (
              <p role="alert" className="text-sm text-red-700">{error || '選択した生徒の一部が送信対象外になりました。宛先を確認してください。'}</p>
            )}
            <SendingRecords key={workspace.revision} api={api} initial={workspace.records} recentId={submission?.id} onDenied={scopeChanged} />
            {preview && <ConfirmationDialog preview={preview.value} submitting={action === 'confirm'} error={error}
              onBack={() => { setPreview(null); setError(''); }} onConfirm={() => void confirm()} />}
          </>
        )}
      </div>
    </main>
  );
}
