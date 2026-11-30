'use client';

import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ApiError, createApiClient, isSendAllowed, type BulkLocation, type BulkMailContent,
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
type Draft = BulkMailContent & { owner: string; selected: Set<string>; selectionChanged: boolean };
type Preview = { owner: string; value: BulkMailPreview; personIds: string[] };
type Submission = { owner: string; id: string; locationIds: string[]; stopped: boolean };
const lineBreak = /[\r\n\u2028\u2029]/u;

function emptyDraft(owner: string): Draft {
  return { owner, subject: '', body: '', selected: new Set(), selectionChanged: false };
}

export default function BulkMailPage() {
  const api = useMemo(() => createApiClient(), []);
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [draft, setDraft] = useState(() => emptyDraft(''));
  const [preview, setPreview] = useState<Preview | null>(null);
  const [action, setAction] = useState<'preview' | 'confirm' | 'stop' | null>(null);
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
        setLoadError('此账号无权使用群发邮件。');
        return;
      }
      const owner = JSON.stringify([user.tenant_code, user.user_id, user.role]);
      setSubscriptionDeniedFor((current) => current === owner ? current : null);
      const license = await api.getLicense('cookie-session');
      if (revision !== generation.current) return;
      if (license.bulk_mail_available !== true) {
        setDraft(emptyDraft(''));
        setPreview(null);
        setLoadError('当前环境未开放群发邮件。');
        return;
      }
      const [{ locations }, records] = await Promise.all([api.getBulkRecipients(), api.getBulkRecords()]);
      if (revision !== generation.current) return;
      const valid = new Set(locations.flatMap((place) => place.people.map((p) => p.id)));
      const validLocations = new Set(locations.map((place) => place.id));
      const canSend = isSendAllowed(license);
      setDraft((current) => {
        if (current.owner !== owner) return emptyDraft(owner);
        const selected = new Set([...current.selected].filter((id) => valid.has(id)));
        return { ...current, selected, selectionChanged: current.selectionChanged || selected.size !== current.selected.size };
      });
      setPreview((current) => current?.owner === owner && canSend && current.personIds.every((id) => valid.has(id))
        && current.value.locations.every((old) => locations.some((place) => place.id === old.id && place.name === old.name))
        ? current : null);
      setSubmission((current) => current?.owner === owner && current.locationIds.every((id) => validLocations.has(id)) ? current : null);
      setWorkspace({ revision, owner, locations, records, canSend });
    } catch (cause) {
      if (revision !== generation.current) return;
      setPreview(null);
      if (cause instanceof ApiError && [401, 403].includes(cause.status)) {
        setDraft(emptyDraft(''));
        setLoadError('登录或群发权限已失效，请返回工作台。');
      } else setLoadError('群发页面加载失败，请重试。');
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
    setError('可用范围或收件资格已变化，请核对当前名单并重新预览。');
    void reload();
  }, [reload]);

  function selectPeople(ids: string[], checked: boolean) {
    setDraft((current) => {
      const selected = new Set(current.selected);
      for (const id of ids) {
        if (checked) selected.add(id);
        else selected.delete(id);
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

  const titleError = lineBreak.test(draft.subject) ? '标题只接受一行文字。'
    : [...draft.subject].length > 255 ? '标题最多可填写 255 个字符。' : '';
  const bulkSendDenied = workspace?.owner === subscriptionDeniedFor;
  const ready = workspace?.canSend && !bulkSendDenied && draft.selected.size > 0 && draft.subject.trim() && draft.body.trim() && !titleError;
  async function review(event: FormEvent) {
    event.preventDefault();
    if (!ready || !workspace || action || preview) return;
    const revision = generation.current;
    const personIds = [...draft.selected];
    setAction('preview');
    setError('');
    setSubmission(null);
    setDraft({ ...draft, selectionChanged: false });
    try {
      const value = await api.previewBulkMail({ person_ids: personIds, subject: draft.subject, body: draft.body });
      if (revision === generation.current) setPreview({ owner: workspace.owner, value, personIds });
    } catch (cause) {
      if (revision !== generation.current) return;
      if (cause instanceof ApiError && cause.code === 'SUBSCRIPTION_NOT_SENDABLE') subscriptionDenied(workspace.owner);
      else if (cause instanceof ApiError && [401, 403, 404, 409, 410].includes(cause.status)) scopeChanged();
      else if (cause instanceof ApiError && [400, 413, 422].includes(cause.status)) setError('请检查标题、正文和所选人数。内容过长时，请缩短后再预览。');
      else setError('预览暂时无法加载，请重试。');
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
      setSubmission({ owner: workspace.owner, id, locationIds: preview.value.locations.map((place) => place.id), stopped: false });
      void reload();
    } catch (cause) {
      if (revision !== generation.current) return;
      if (cause instanceof ApiError && cause.code === 'SUBSCRIPTION_NOT_SENDABLE') subscriptionDenied(workspace.owner);
      else if (cause instanceof ApiError && (cause.code === 'BULK_SELECTION_CHANGED' || [400, 401, 403, 404, 410, 422].includes(cause.status))) scopeChanged();
      else setError('未取得提交结果。可在此重试同一次确认。');
    } finally {
      confirming.current = false;
      if (revision === generation.current) setAction(null);
    }
  }

  async function stop() {
    if (!submission || action) return;
    const revision = generation.current;
    setAction('stop');
    setError('');
    try {
      await api.stopBulkMail(submission.id);
      if (revision === generation.current) setSubmission({ ...submission, stopped: true });
    } catch (cause) {
      if (revision !== generation.current) return;
      if (cause instanceof ApiError && [401, 403, 404, 410].includes(cause.status)) scopeChanged();
      else setError('未取得停止结果，请重试。');
    } finally {
      if (revision === generation.current) setAction(null);
    }
  }

  return (
    <main className="min-h-screen bg-stone-100 px-4 py-6 text-slate-950 sm:px-6">
      <div className="mx-auto max-w-6xl space-y-5">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-2xl font-semibold">群发邮件</h1>
          <a href="/" className="text-sm font-medium text-emerald-800 hover:underline">返回工作台</a>
        </header>
        {!workspace ? loadError ? (
          <div className="rounded border bg-white p-4">
            <p role="alert">{loadError}</p>
            <button type="button" onClick={() => void reload()} className="mt-3 rounded border px-3 py-1.5">重试</button>
          </div>
        ) : <p role="status">正在加载群发页面…</p> : (
          <>
            <form onSubmit={review}>
              <fieldset disabled={Boolean(action || preview)} className="grid min-w-0 gap-4 md:grid-cols-2">
                <RecipientTree locations={workspace.locations} selected={draft.selected} onSelect={selectPeople} />
                <section aria-labelledby="bulk-write" className="min-w-0 space-y-4 rounded-lg border border-slate-200 bg-white p-5">
                  <h2 id="bulk-write" className="text-lg font-semibold">邮件内容</h2>
                  <div>
                    <label htmlFor="bulk-subject" className="font-medium">标题</label>
                    <p id="subject-help" className="mb-2 mt-1 text-sm text-slate-600">请填写单行标题。例如：周五接待时间调整。</p>
                    <input id="bulk-subject" aria-describedby="subject-help" required value={draft.subject}
                      aria-invalid={Boolean(titleError)} onChange={(e) => { setDraft({ ...draft, subject: e.target.value }); setError(''); }}
                      onPaste={(e) => {
                        if (lineBreak.test(e.clipboardData.getData('text/plain'))) {
                          e.preventDefault();
                          setError('标题只接受一行文字。');
                        }
                      }}
                      className="w-full rounded border border-slate-300 px-3 py-2" />
                    {titleError && <p role="alert" className="mt-1 text-sm text-red-700">{titleError}</p>}
                  </div>
                  <div>
                    <label htmlFor="bulk-body" className="font-medium">正文</label>
                    <p id="body-help" className="mb-2 mt-1 text-sm text-slate-600">可分段填写纯文本。例如：本周五的接待时间调整为下午两点至五点。</p>
                    <textarea id="bulk-body" aria-describedby="body-help" rows={6} required value={draft.body}
                      onChange={(e) => setDraft({ ...draft, body: e.target.value })} className="w-full rounded border border-slate-300 px-3 py-2" />
                  </div>
                </section>
              </fieldset>
              <div className="mt-4 flex flex-wrap items-center justify-end gap-3">
                {bulkSendDenied ? (
                  <p role="alert" className="text-sm text-slate-700">当前订阅尚未生效或已停止发送。请在订阅可用时重新打开此页。发送记录仍可查看。</p>
                ) : !workspace.canSend && <p className="text-sm text-slate-600">当前订阅无法发送邮件。</p>}
                <button type="submit" disabled={!ready || Boolean(action || preview)}
                  className="rounded-md bg-emerald-700 px-5 py-2.5 font-semibold text-white hover:bg-emerald-800 disabled:cursor-not-allowed disabled:bg-slate-400">
                  {action === 'preview' ? '正在预览…' : '确认并发送'}
                </button>
              </div>
            </form>
            {!preview && (error || draft.selectionChanged) && (
              <p role="alert" className="text-sm text-red-700">{error || '部分已选人员已不可用，请重新核对收件范围。'}</p>
            )}
            {submission && (
              <div className="flex flex-wrap items-center gap-3 rounded border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-900">
                <p role="status">{submission.stopped ? '已请求停止其余待发组。已受理的邮件无法撤回。' : '群发已提交。'}</p>
                {!submission.stopped && (
                  <button type="button" disabled={Boolean(action)} onClick={() => void stop()} className="rounded border border-emerald-300 px-3 py-1.5 disabled:opacity-50">停止本批待发组</button>
                )}
              </div>
            )}
            <SendingRecords key={workspace.revision} api={api} initial={workspace.records} onDenied={scopeChanged} />
            {preview && <ConfirmationDialog preview={preview.value} submitting={action === 'confirm'} error={error}
              onBack={() => { setPreview(null); setError(''); }} onConfirm={() => void confirm()} />}
          </>
        )}
      </div>
    </main>
  );
}
