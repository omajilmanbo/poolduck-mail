'use client';

import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ApiError,
  CreatedPlatformTenant,
  PlatformAdminSummary,
  PlatformEnvironment,
  PlatformTenantSummary,
  createPlatformApiClient,
} from '../../src/api/client';
import { downloadTenantProvisioningCsv } from '../../src/platform/tenant-provisioning-csv';
import PlatformManualView from './manual';

type CreatedTenantProvisioning = {
  tenant: CreatedPlatformTenant;
  initialName: string;
  managerEmail: string;
};

function localInput(date: Date) {
  const shifted = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return shifted.toISOString().slice(0, 16);
}

function subscriptionLabel(status: string) {
  switch (status) {
    case 'trial': return 'トライアル中';
    case 'active': return '契約中';
    case 'expired': return '期限切れ';
    case 'suspended': return '利用停止中';
    default: return '不明';
  }
}

// Keep the action names quoted in the platform operations manual.
function subscriptionButtonLabel(status: string) {
  if (status === 'trial') return 'トライアル';
  if (status === 'suspended') return '一時停止中';
  return subscriptionLabel(status);
}

function tenantLabel(status: string) {
  switch (status) {
    case 'active': return '利用中';
    case 'suspended': return '利用停止中';
    case 'pending_delete': return '削除保留中';
    case 'staging_deleting': return '削除処理中';
    case 'purged': return '完全削除済み';
    default: return '不明';
  }
}

function message(error: unknown) {
  if (error instanceof ApiError) {
    const safe: Record<string, string> = {
      NETWORK_ERROR: '接続できませんでした。通信環境をご確認ください。',
      INVALID_SUBSCRIPTION_INTERVAL: '契約の開始日時と終了日時をご確認ください。',
      EXPIRED_SUBSCRIPTION_END_IN_FUTURE: '「期限切れ」にするには、終了日時を現在の時刻と同じか、それより前に設定してください。',
      SUSPENSION_INTERVAL_MUST_BE_PRESERVED: '一時停止する際は契約期間を変更できません。',
      PLATFORM_TENANT_NOT_FOUND: '指定されたテナントが見つかりません。',
      PLATFORM_TENANT_PENDING_DELETE: '削除手続き中のテナントは変更できません。',
      PLATFORM_TENANT_NOT_PENDING_DELETE: 'このテナントは復元の対象ではありません。',
      PLATFORM_TENANT_RESTORE_STATE_INVALID: '現在の状態では復元できません。テナントの状態を更新してください。',
      PLATFORM_TENANT_DELETE_ENV_UNAVAILABLE: 'この環境ではテナントを削除できません。',
      PLATFORM_TENANT_RESTORE_ENV_UNAVAILABLE: 'この環境ではテナントを復元できません。',
      LOCATION_LIMIT_BELOW_CURRENT_USAGE: '現在の拠点数以上の上限を設定してください。',
      PLATFORM_VERSION_CONFLICT: '情報が更新されました。再読み込みしてからやり直してください。',
      IDEMPOTENCY_KEY_CONFLICT: 'すでに別の内容で登録されています。最初に入力した内容に戻して再度お試しください。',
      PLATFORM_DELETE_PASSWORD_INVALID: '管理者パスワードが正しくないため、削除しませんでした。',
      PLATFORM_TENANT_ACTIVE_SUBSCRIPTION: '契約中のテナントは削除できません。',
      PLATFORM_TENANT_RESTORE_EXPIRED: '復元期限を過ぎたため、復元できません。',
    };
    if (error.code && Object.hasOwn(safe, error.code)) return safe[error.code];
    if (error.status === 401) return 'ログインの有効期限が切れました。再度ログインしてください。';
    if (error.status === 403) return 'この操作を行う権限がありません。';
    if (error.status === 400) return '入力内容をご確認ください。';
    return '処理を完了できませんでした。最新の状態をご確認ください。';
  }
  return '接続できませんでした。通信環境を確認し、再度お試しください。';
}

function stagingCleanupState(tenant: PlatformTenantSummary, now: number) {
  if (tenant.status !== 'staging_deleting') return null;
  const operation = tenant.recent_platform_operation;
  if (operation?.action === 'platform.tenant.staging_delete' && operation.result === 'failure') {
    return 'failed';
  }
  const startedAt = operation ? Date.parse(operation.created_at) : NaN;
  if (operation?.action === 'platform.tenant.staging_delete_started' &&
      operation.result === 'success' && Number.isFinite(startedAt) &&
      startedAt <= now && now - startedAt < 10 * 60_000) {
    return 'in_progress';
  }
  return 'unknown';
}

export default function PlatformPage() {
  const api = useMemo(() => createPlatformApiClient(), []);
  const [admin, setAdmin] = useState<PlatformAdminSummary | null>(null);
  const [manualOpen, setManualOpen] = useState(false);
  const manualButton = useRef<HTMLButtonElement>(null);
  const [mailMode, setMailMode] = useState<'mock' | 'oci_email_delivery_https' | 'unknown'>('unknown');
  const [environment, setEnvironment] = useState<PlatformEnvironment | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<PlatformTenantSummary | null>(null);
  const [deletePassword, setDeletePassword] = useState('');
  const [deleteError, setDeleteError] = useState('');
  const [notice, setNotice] = useState('');
  const [tenants, setTenants] = useState<PlatformTenantSummary[]>([]);
  const [selectedCode, setSelectedCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const openingKey = useRef<string | null>(null);
  const [created, setCreated] = useState<CreatedTenantProvisioning | null>(null);
  const [name, setName] = useState('');
  const [managerEmail, setManagerEmail] = useState('');
  const [status, setStatus] = useState<'trial' | 'active'>('trial');
  const [startAt, setStartAt] = useState(() => localInput(new Date()));
  const [endAt, setEndAt] = useState(() =>
    localInput(new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)),
  );
  const [limit, setLimit] = useState(1);
  const [limitDraft, setLimitDraft] = useState(1);
  const [subscriptionStartDraft, setSubscriptionStartDraft] = useState('');
  const [subscriptionEndDraft, setSubscriptionEndDraft] = useState('');

  const selected = tenants.find((tenant) => tenant.tenant_code === selectedCode);

  const load = useCallback(async () => {
    try {
      const [me, items] = await Promise.all([api.getMe(), api.getTenants()]);
      setAdmin(me.admin);
      setTenants(items);
      setSelectedCode((current) =>
        items.some((item) => item.tenant_code === current)
          ? current
          : (items[0]?.tenant_code ?? ''),
      );
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) {
        window.location.replace('/platform/login');
        return;
      }
      setError(message(caught));
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!tenants.some((tenant) => tenant.status === 'staging_deleting')) return;
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [tenants]);

  useEffect(() => {
    void api.getMailMode()
      .then((result) => {
        setMailMode(
          result?.mode === 'mock' || result?.mode === 'oci_email_delivery_https'
            ? result.mode
            : 'unknown',
        );
      })
      .catch(() => setMailMode('unknown'));
  }, [api]);

  useEffect(() => {
    void api.getEnvironment().then(setEnvironment).catch(() => setEnvironment(null));
  }, [api]);

  useEffect(() => {
    if (selected) {
      setLimitDraft(selected.location_limit);
      if (selected.subscription) {
        setSubscriptionStartDraft(
          localInput(new Date(selected.subscription.start_at)),
        );
        setSubscriptionEndDraft(
          localInput(new Date(selected.subscription.end_at)),
        );
      }
    }
  }, [selected]);

  async function createTenant(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !window.confirm(`テナント「${name}」を「${subscriptionLabel(status)}」で作成しますか？`)) return;
    setBusy(true);
    setError('');
    setCreated(null);
    try {
      const initialName = name.trim();
      const initialManagerEmail = managerEmail.trim().toLowerCase();
      openingKey.current ??= crypto.randomUUID();
      const result = await api.createTenant(
        {
          name: initialName,
          manager_email: initialManagerEmail,
          subscription_status: status,
          start_at: new Date(startAt).toISOString(),
          end_at: new Date(endAt).toISOString(),
          location_limit: limit,
        },
        openingKey.current,
      );
      openingKey.current = null;
      setCreated({
        tenant: result,
        initialName,
        managerEmail: initialManagerEmail,
      });
      setName('');
      setManagerEmail('');
      await load();
      setSelectedCode(result.tenant_code);
    } catch (caught) {
      const uncertain = !(caught instanceof ApiError) || caught.status === 0 || caught.status >= 500;
      setError(uncertain ? '作成結果を確認できません。この画面を閉じず、入力内容を変えずに再送信して結果をご確認ください。' : message(caught));
    } finally {
      setBusy(false);
    }
  }

  async function changeLimit() {
    if (!selected) return;
    if (
      !window.confirm(
        `${selected.name}（${selected.tenant_code}）の拠点数の上限を ${selected.location_limit} から ${limitDraft} に変更しますか？`,
      )
    ) {
      return;
    }
    setBusy(true);
    setError('');
    try {
      const updated = await api.updateLocationLimit(
        selected.tenant_code,
        limitDraft,
        selected.platform_version,
      );
      setTenants((items) =>
        items.map((item) =>
          item.tenant_code === updated.tenant_code ? updated : item,
        ),
      );
    } catch (caught) {
      setError(message(caught));
    } finally {
      setBusy(false);
    }
  }

  async function changeSubscription(
    next: 'trial' | 'active' | 'expired' | 'suspended',
  ) {
    if (!selected?.subscription) return;
    if (
      !window.confirm(
        `${selected.name}（${selected.tenant_code}）の契約状況を「${subscriptionLabel(next)}」に変更しますか？`,
      )
    ) {
      return;
    }
    setBusy(true);
    setError('');
    try {
      const preserveInterval = next === 'suspended';
      const updated = await api.updateSubscription(selected.tenant_code, {
        status: next,
        start_at: preserveInterval
          ? selected.subscription.start_at
          : new Date(subscriptionStartDraft).toISOString(),
        end_at: preserveInterval
          ? selected.subscription.end_at
          : new Date(subscriptionEndDraft).toISOString(),
        version: selected.subscription.version,
      });
      setTenants((items) =>
        items.map((item) =>
          item.tenant_code === updated.tenant_code ? updated : item,
        ),
      );
    } catch (caught) {
      setError(message(caught));
    } finally {
      setBusy(false);
    }
  }

  async function confirmDeletion(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!deleteTarget || !deletePassword || busy) return;
    const targetCode = deleteTarget.tenant_code;
    const password = deletePassword;
    setDeletePassword('');
    setBusy(true);
    setError('');
    setDeleteError('');
    setNotice('');
    try {
      const result = await api.deleteTenant(targetCode, password);
      setDeleteTarget(null);
      await load();
      setNotice(result.status === 'deleted'
        ? `検証環境のテナント ${targetCode} のデータを削除しました。復元できません。`
        : `テナント ${targetCode} の利用を停止しました。復元期限を過ぎると完全に削除されます。画面に表示される復元期限をご確認ください。`);
    } catch (caught) {
      setDeleteError(caught instanceof ApiError && caught.code !== 'NETWORK_ERROR'
        ? message(caught)
        : '処理結果を確認できません。テナントの状態を更新してください。検証環境で削除中のままの場合は、パスワードを再入力してお試しください。');
      if (!(caught instanceof ApiError && caught.code === 'PLATFORM_DELETE_PASSWORD_INVALID')) {
        void load();
      }
    } finally {
      setBusy(false);
      setDeletePassword('');
    }
  }

  async function restoreSelected() {
    if (!selected || busy || environment?.environment !== 'production') return;
    if (!window.confirm(`テナント「${selected.name}」（${selected.tenant_code}）を復元しますか？契約期間は延長されません。メールは再送信されません。`)) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await api.restoreTenant(selected.tenant_code);
      await load();
      setNotice(`テナント ${selected.tenant_code} を復元しました。契約期間は以前のままです。`);
    } catch (caught) {
      setError(message(caught));
      await load();
    } finally {
      setBusy(false);
    }
  }

  if (manualOpen) {
    return <PlatformManualView getManual={api.getManual} onBack={() => {
      setManualOpen(false);
      requestAnimationFrame(() => manualButton.current?.focus());
    }} />;
  }

  const environmentLabel = environment?.environment === 'production' ? '本番環境'
    : environment?.environment === 'staging' ? '検証環境' : '環境を確認できません';
  const pending = selected?.status === 'pending_delete';
  const expired = pending && selected?.purge_after
    ? new Date(selected.purge_after).getTime() <= Date.now() : false;
  const cleanupState = selected ? stagingCleanupState(selected, now) : null;

  return (
    <main className="mx-auto min-h-screen max-w-7xl px-4 py-5 sm:px-6">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-700 pb-5">
        <div>
          <p className="text-xs font-semibold uppercase tracking-[0.2em] text-cyan-400">
            Poolduck Mail
          </p>
          <h1 className="mt-1 text-2xl font-semibold">運営管理画面</h1>
          <p className="mt-1 text-sm text-slate-400">{admin?.email_masked}</p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
        {admin && (
          <button ref={manualButton} type="button" onClick={() => setManualOpen(true)}
            className="rounded-md border border-slate-600 px-3 py-2 text-sm hover:bg-slate-800">
            運用マニュアル
          </button>
        )}
        <a href="/platform/audit" className="rounded-md border border-slate-600 px-3 py-2 text-sm hover:bg-slate-800">運営操作履歴</a>
        <button
          onClick={() =>
            void api.logout().finally(() => window.location.replace('/platform/login'))
          }
          className="rounded-md border border-slate-600 px-3 py-2 text-sm hover:bg-slate-800"
        >
          ログアウト
        </button>
        </div>
      </header>

      <section className="mt-5 rounded-lg border border-slate-700 bg-slate-900 p-4" aria-label="メール送信モード">
        <h2 className="text-sm font-semibold text-slate-200">メール送信モード</h2>
        <p className="mt-1 text-lg font-semibold" data-testid="platform-mail-mode">
          {mailMode === 'mock'
            ? 'シミュレーション送信'
            : mailMode === 'oci_email_delivery_https'
              ? '実送信'
              : '確認できません'}
        </p>
        <p className="mt-1 text-xs text-slate-400">サービス全体の送信設定です。個々のメールの到着状況は示しません。</p>
      </section>

      <section className="mt-4 rounded-lg border border-slate-700 bg-slate-900 p-4" aria-label="稼働環境">
        <h2 className="text-sm font-semibold text-slate-200">稼働環境</h2>
        <p className="mt-1 text-lg font-semibold">{environmentLabel}</p>
        {!environment?.deletion_enabled ? <p className="text-xs text-amber-200">この環境ではテナントを削除できません。</p> : null}
      </section>

      {error ? (
        <div className="mt-5 rounded-md border border-red-800 bg-red-950/50 px-4 py-3 text-sm text-red-200">
          {error}
        </div>
      ) : null}

      {notice ? <p role="status" className="mt-5 rounded-md border border-emerald-700 bg-emerald-950/50 px-4 py-3 text-sm text-emerald-200">{notice}</p> : null}

      {created ? (
        <section className="mt-5 rounded-lg border border-amber-500 bg-amber-950/40 p-5">
          <h2 className="font-semibold text-amber-200">初回ログイン情報</h2>
          <p className="mt-2 text-sm text-amber-100">
            承認された安全な方法でお渡しください。閉じると、この情報は再表示できません。
          </p>
          <dl className="mt-4 grid gap-3 text-sm sm:grid-cols-2">
            <div><dt className="text-slate-400">テナント名</dt><dd>{created.initialName}</dd></div>
            <div><dt className="text-slate-400">テナントコード</dt><dd className="font-mono">{created.tenant.tenant_code}</dd></div>
            <div><dt className="text-slate-400">管理者のメールアドレス</dt><dd className="break-all">{created.managerEmail}</dd></div>
            <div><dt className="text-slate-400">仮パスワード</dt><dd data-testid="temporary-password" className="break-all font-mono">{created.tenant.temporary_password}</dd></div>
          </dl>
          <p className="mt-4 text-xs text-amber-100">
            CSVには仮パスワードがそのまま記載されます。安全に保管し、引き渡し後は速やかに削除してください。
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => downloadTenantProvisioningCsv({
                tenantName: created.initialName,
                tenantCode: created.tenant.tenant_code,
                managerEmail: created.managerEmail,
                temporaryPassword: created.tenant.temporary_password,
              })}
              className="rounded-md bg-cyan-500 px-3 py-2 text-sm font-semibold text-slate-950"
            >
              初回ログイン情報をCSVで保存
            </button>
            <button
              type="button"
              onClick={() => setCreated(null)}
              className="rounded-md bg-amber-400 px-3 py-2 text-sm font-semibold text-slate-950"
            >
              保存したので表示を閉じる
            </button>
          </div>
        </section>
      ) : null}

      <div className="mt-6 grid gap-6 xl:grid-cols-[380px_1fr]">
        <form
          onSubmit={createTenant}
          className="max-h-[calc(100vh-8rem)] overflow-y-auto rounded-lg border border-slate-700 bg-slate-900 p-5"
        >
          <h2 className="text-lg font-semibold">テナントの作成</h2>
          <label className="mt-4 block text-sm">テナント名<input value={name} onChange={(e) => setName(e.target.value)} maxLength={255} required className="mt-1 w-full rounded-md border border-slate-600 bg-slate-950 px-3 py-2" /></label>
          <label className="mt-4 block text-sm">最初の管理者のメールアドレス<input type="email" value={managerEmail} onChange={(e) => setManagerEmail(e.target.value)} required className="mt-1 w-full rounded-md border border-slate-600 bg-slate-950 px-3 py-2" /></label>
          <label className="mt-4 block text-sm">契約開始時の状態<select value={status} onChange={(e) => setStatus(e.target.value as 'trial' | 'active')} className="mt-1 w-full rounded-md border border-slate-600 bg-slate-950 px-3 py-2"><option value="trial">トライアル</option><option value="active">契約中</option></select></label>
          <label className="mt-4 block text-sm">開始日時<input type="datetime-local" value={startAt} onChange={(e) => setStartAt(e.target.value)} required className="mt-1 w-full rounded-md border border-slate-600 bg-slate-950 px-3 py-2" /></label>
          <label className="mt-4 block text-sm">終了日時<input type="datetime-local" value={endAt} onChange={(e) => setEndAt(e.target.value)} required className="mt-1 w-full rounded-md border border-slate-600 bg-slate-950 px-3 py-2" /></label>
          <label className="mt-4 block text-sm">拠点数の上限<input type="number" min={1} value={limit} onChange={(e) => setLimit(Number(e.target.value))} required className="mt-1 w-full rounded-md border border-slate-600 bg-slate-950 px-3 py-2" /></label>
          <button disabled={busy} className="sticky bottom-0 mt-5 w-full rounded-md bg-cyan-500 px-4 py-2 font-semibold text-slate-950 disabled:opacity-50">テナントを作成</button>
        </form>

        <section className="min-w-0 rounded-lg border border-slate-700 bg-slate-900 p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-lg font-semibold">テナント情報</h2>
            <select aria-label="テナントを選択" value={selectedCode} onChange={(e) => setSelectedCode(e.target.value)} className="max-w-full rounded-md border border-slate-600 bg-slate-950 px-3 py-2 text-sm">
              {tenants.map((tenant) => <option key={tenant.tenant_code} value={tenant.tenant_code}>{tenant.name} / {tenant.tenant_code}</option>)}
            </select>
          </div>
          {selected ? (
            <div className="mt-5 space-y-5">
              <dl className="grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
                <div><dt className="text-slate-400">テナントコード</dt><dd className="font-mono">{selected.tenant_code}</dd></div>
                <div><dt className="text-slate-400">契約状況</dt><dd>{selected.subscription ? subscriptionLabel(selected.subscription.status) : '未契約'}</dd></div>
                <div><dt className="text-slate-400">管理者</dt><dd>{selected.manager?.email_masked ?? '-'}</dd></div>
                <div><dt className="text-slate-400">拠点数／上限</dt><dd>{selected.location_count} / {selected.location_limit}</dd></div>
                <div><dt className="text-slate-400">契約の更新番号</dt><dd>{selected.subscription?.version ?? '-'}</dd></div>
                <div><dt className="text-slate-400">テナントの更新番号</dt><dd>{selected.platform_version}</dd></div>
                <div><dt className="text-slate-400">テナントの状態</dt><dd>{tenantLabel(selected.status)}</dd></div>
              </dl>
              <div className="rounded-md border border-slate-700 p-4">
                <h3 className="font-medium">契約状況の変更</h3>
                <div className="mt-3 grid gap-3 sm:grid-cols-2">
                  <label className="text-sm">開始日時<input type="datetime-local" value={subscriptionStartDraft} onChange={(e) => setSubscriptionStartDraft(e.target.value)} className="mt-1 w-full rounded-md border border-slate-600 bg-slate-950 px-3 py-2" /></label>
                  <label className="text-sm">終了日時<input type="datetime-local" value={subscriptionEndDraft} onChange={(e) => setSubscriptionEndDraft(e.target.value)} className="mt-1 w-full rounded-md border border-slate-600 bg-slate-950 px-3 py-2" /></label>
                </div>
                <p className="mt-2 text-xs text-slate-400">「一時停止中」を選んでも契約期間は変わりません。「トライアル」または「契約中」に変更する場合は、終了日時を現在の時刻より後に設定してください。「期限切れ」にする場合は、現在の時刻と同じか、それより前に設定してください。</p>
                <div className="mt-3 flex flex-wrap gap-2">
                  {(['trial', 'active', 'expired', 'suspended'] as const).map((next) => (
                    <button key={next} disabled={busy || selected.status === 'pending_delete' || selected.status === 'purged' || selected.status === 'staging_deleting' || selected.subscription?.status === next} onClick={() => void changeSubscription(next)} className="rounded-md border border-slate-600 px-3 py-2 text-sm disabled:opacity-40">{subscriptionButtonLabel(next)}</button>
                  ))}
                </div>
              </div>
              <section className="rounded-md border border-rose-800 p-4" aria-label="テナントの削除と復元">
                <h3 className="font-medium text-rose-200">テナントの削除と復元</h3>
                {pending && environment?.environment === 'production' ? (
                  <p className="mt-2 text-sm text-amber-200">
                    利用停止中です。復元期限：{selected.purge_after ? new Date(selected.purge_after).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' }) + ' JST' : '不明'}。
                    {expired ? ' 復元期限を過ぎたため、復元できません。完全削除を待っています。' : ' 復元期限より前に復元してください。'}
                    復元できるかどうかは、最終的にサーバーの時刻で判定されます。
                  </p>
                ) : null}
                {selected.status === 'purged' ? <p className="mt-2 text-sm text-slate-300">完全に削除されました。復元や再利用はできません。</p> : null}
                {cleanupState === 'in_progress' ? <p role="status" className="mt-2 text-sm text-amber-200">削除中です。対象のテナントは利用できません。状態を更新して結果をご確認ください。</p> : null}
                {cleanupState === 'failed' ? <p role="alert" className="mt-2 text-sm text-rose-200">削除に失敗しました。対象のテナントは引き続き利用できません。原因を確認し、パスワードを再入力してお試しください。</p> : null}
                {cleanupState === 'unknown' ? <p role="status" className="mt-2 text-sm text-amber-200">削除結果を確認できません。処理が中断した可能性があります。対象は利用停止中です。状態を確認し、パスワードを再入力してお試しください。</p> : null}
                <div className="mt-3 flex flex-wrap gap-2">
                  {cleanupState ? <button type="button" disabled={busy} onClick={() => void load()} className="rounded-md border border-slate-600 px-3 py-2 text-sm disabled:opacity-50">削除状況を更新</button> : null}
                  {environment?.deletion_enabled && selected.subscription?.status !== 'active' && !pending && selected.status !== 'purged' && cleanupState !== 'in_progress' ? (
                    <button type="button" disabled={busy} onClick={() => { setDeleteTarget(selected); setDeletePassword(''); setDeleteError(''); setError(''); }} className="rounded-md border border-rose-500 px-3 py-2 text-sm text-rose-100 disabled:opacity-50">
                      {selected.status === 'staging_deleting' ? '削除を再試行' : 'テナントを削除'}
                    </button>
                  ) : null}
                  {pending && environment?.environment === 'production' && !expired ? (
                    <button type="button" disabled={busy} onClick={() => void restoreSelected()} className="rounded-md border border-amber-500 px-3 py-2 text-sm text-amber-100 disabled:opacity-50">テナントを復元</button>
                  ) : null}
                </div>
                {selected.subscription?.status === 'active' ? <p className="mt-2 text-xs text-slate-400">契約中のテナントは削除できません。</p> : null}
              </section>
              <div className="rounded-md border border-slate-700 p-4">
                <h3 className="font-medium">拠点数の上限</h3>
                <div className="mt-3 flex flex-wrap gap-2">
                  <input aria-label="変更後の拠点数の上限" type="number" min={1} value={limitDraft} onChange={(e) => setLimitDraft(Number(e.target.value))} className="w-32 rounded-md border border-slate-600 bg-slate-950 px-3 py-2" />
                  <button disabled={busy || limitDraft < 1} onClick={() => void changeLimit()} className="rounded-md bg-cyan-500 px-3 py-2 text-sm font-semibold text-slate-950 disabled:opacity-50">上限を変更</button>
                </div>
              </div>
              <p className="text-xs text-slate-500">
                ここで確認できるのはテナント情報、契約状況、拠点数の上限、管理者情報の一部です。利用者情報やスキャン履歴、メール、テナント内の操作履歴の閲覧、代理ログインはできません。
              </p>
            </div>
          ) : <p className="mt-5 text-sm text-slate-400">テナントはありません。</p>}
        </section>
      </div>
      {deleteTarget ? (
        <div role="dialog" aria-modal="true" aria-label="テナント削除の確認" className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4">
          <form onSubmit={(event) => void confirmDeletion(event)} className="w-full max-w-lg rounded-lg border border-rose-600 bg-slate-900 p-5 shadow-xl">
            <h2 className="text-lg font-semibold text-rose-200">テナント削除の確認</h2>
            <p className="mt-3 text-sm">テナント：{deleteTarget.name}</p>
            <p className="mt-1 text-sm">テナントコード：<span className="font-mono">{deleteTarget.tenant_code}</span></p>
            <p className="mt-1 text-sm">稼働環境：{environmentLabel}</p>
            <p className="mt-3 text-sm text-amber-200">
              {environment?.environment === 'production'
                ? '削除するとスキャンとメール送信が直ちに停止します。1年間は復元が可能で、この間は定期削除も停止します。復元した時点で保存期限を過ぎた記録は直ちに削除対象に戻ります。復元期限を過ぎるとスキャン、メール、操作履歴を削除し、個人情報を含まない最小限の削除記録のみを残します。'
                : '検証環境では、このテナントのデータと履歴を直ちにすべて削除します。復元できません。削除に失敗しても利用停止は続きます。パスワードを再入力して再試行できます。'}
            </p>
            <label className="mt-4 block text-sm">現在の運営管理者パスワード
              <input aria-label="削除確認用パスワード" type="password" autoComplete="off" value={deletePassword}
                onChange={(event) => setDeletePassword(event.target.value)} required autoFocus
                className="mt-1 w-full rounded-md border border-slate-600 bg-slate-950 px-3 py-2" />
            </label>
            {deleteError ? <p role="alert" className="mt-3 text-sm text-rose-200">{deleteError}</p> : null}
            <div className="mt-5 flex flex-wrap justify-end gap-2">
              <button type="button" disabled={busy} onClick={() => { setDeleteTarget(null); setDeletePassword(''); setDeleteError(''); }} className="rounded-md border border-slate-600 px-3 py-2 text-sm">キャンセル</button>
              <button type="submit" disabled={busy || !deletePassword} className="rounded-md bg-rose-500 px-3 py-2 text-sm font-semibold text-slate-950 disabled:opacity-50">削除を確定</button>
            </div>
          </form>
        </div>
      ) : null}
    </main>
  );
}
