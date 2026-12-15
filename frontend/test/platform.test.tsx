import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PlatformLoginPage from '../app/platform/login/page';
import PlatformPage from '../app/platform/page';
import { createPlatformApiClient, type PlatformTenantSummary } from '../src/api/client';

describe('platform API client', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('uses the independent platform login contract without tenant_code', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          expires_in: 900,
          admin: {
            platform_admin_id: 'admin-1',
            email_masked: 'r***t@example.local',
            identity_version: 1,
            session_id: 'session-1',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    await createPlatformApiClient({ baseUrl: 'http://api.local/' }).login(
      'root@example.local',
      'secret',
    );
    const [, init] = fetchMock.mock.calls[0];
    expect(fetchMock.mock.calls[0][0]).toBe(
      'http://api.local/api/platform/auth/login',
    );
    expect(JSON.parse(init.body as string)).toEqual({
      email: 'root@example.local',
      password: 'secret',
    });
    expect(init.body).not.toContain('tenant_code');
  });

  it.each([
    ['getMailMode', 'mail-mode', { mode: 'mock' }],
    ['getEnvironment', 'environment', { environment: 'unavailable', deletion_enabled: false }],
  ] as const)('uses a credentialed CORS simple GET for %s', async (method, endpoint, body) => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(body), {
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const api = createPlatformApiClient({ baseUrl: 'http://localhost:3001' });

    await expect(api[method]()).resolves.toEqual(body);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      `http://localhost:3001/api/platform/auth/${endpoint}`,
      expect.objectContaining({
        method: 'GET',
        credentials: 'include',
        headers: { Accept: 'application/json' },
      }),
    );
  });

  it('refreshes only through the platform auth endpoint', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ status: 'ok' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);
    await createPlatformApiClient({ baseUrl: 'http://api.local' }).getTenants();
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'http://api.local/api/platform/tenants',
      'http://api.local/api/platform/auth/refresh',
      'http://api.local/api/platform/tenants',
    ]);
  });
});

describe('platform login UI', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('shows an independent email/password login and no MFA or tenant field', () => {
    render(<PlatformLoginPage />);
    expect(screen.getByRole('heading', { name: '運営管理者ログイン' })).toBeTruthy();
    expect(screen.getByLabelText('運営管理者のメールアドレス')).toBeTruthy();
    expect(screen.getByLabelText('パスワード')).toBeTruthy();
    expect(screen.queryByText(/tenant_code/i)).toBeNull();
    expect(screen.queryByText(/MFA|TOTP/i)).toBeNull();
  });

  it('does not retain the password after a failed login', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('offline')));
    render(<PlatformLoginPage />);
    fireEvent.change(screen.getByLabelText('運営管理者のメールアドレス'), {
      target: { value: 'root@example.local' },
    });
    const password = screen.getByLabelText('パスワード') as HTMLInputElement;
    fireEvent.change(password, { target: { value: 'Secret123!' } });
    fireEvent.click(screen.getByTestId('platform-login-submit'));
    await waitFor(() => expect(password.value).toBe(''));
    expect(screen.getByText(/接続できませんでした/)).toBeTruthy();
  });
});

describe('platform console', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('loads the manual on demand, discards hidden content and retries without stale text', async () => {
    const read = mockPlatformDeletion('production');
    const getManual = vi.fn()
      .mockResolvedValueOnce(Response.json({ sections: [{ title: '項目', items: ['初回の本文'] }] }))
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValueOnce(Response.json({ sections: [{ title: '項目', items: ['更新後の本文'] }] }));
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) =>
      url.endsWith('/api/platform/auth/manual') ? getManual(init) : read(url, init));
    render(<PlatformPage />);
    const open = await screen.findByRole('button', { name: '運用マニュアル' });
    expect(getManual).not.toHaveBeenCalled();
    fireEvent.click(open);
    await screen.findByText('初回の本文');
    expect(getManual).toHaveBeenCalledWith(expect.objectContaining({
      method: 'GET', credentials: 'include', cache: 'no-store',
    }));

    const scroll = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    const contents = screen.getByRole('navigation', { name: '目次' });
    contents.scrollTop = 120;
    fireEvent.click(screen.getByRole('button', { name: 'ページの先頭に戻る' }));
    expect(scroll).toHaveBeenCalledWith({ top: 0 });
    expect(contents.scrollTop).toBe(0);
    expect(document.activeElement).toBe(screen.getByRole('main'));
    expect(screen.getByText('初回の本文')).toBeTruthy();
    expect(getManual).toHaveBeenCalledTimes(1);

    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    fireEvent(document, new Event('visibilitychange'));
    expect(screen.queryByText('初回の本文')).toBeNull();
    hidden.mockReturnValue(false);
    fireEvent(document, new Event('visibilitychange'));
    await screen.findByRole('alert');
    expect(screen.queryByText('初回の本文')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '再読み込み' }));
    await screen.findByText('更新後の本文');
    fireEvent.click(screen.getByRole('button', { name: '管理画面に戻る' }));
    expect(screen.queryByText('更新後の本文')).toBeNull();
    expect(screen.getByRole('heading', { name: '運営管理画面' })).toBeTruthy();
  });

  it('reuses the opening key after a lost response and rotates it after success', async () => {
    const keys: string[] = [];
    const requestIds: string[] = [];
    const read = mockPlatformDeletion('production');
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (!url.endsWith('/api/platform/tenants') || init?.method !== 'POST') return read(url, init);
      const headers = new Headers(init.headers);
      keys.push(headers.get('Idempotency-Key') ?? '');
      requestIds.push(headers.get('X-Request-Id') ?? '');
      if (keys.length === 1) throw new TypeError('synthetic lost response');
      return Response.json({ ...deletionTenant, temporary_password: 'synthetic', idempotency_replayed: keys.length === 2 });
    });
    render(<PlatformPage />);
    const submit = await screen.findByRole('button', { name: 'テナントを作成' });
    const fill = () => {
      fireEvent.change(screen.getByLabelText('テナント名'), { target: { value: 'Synthetic' } });
      fireEvent.change(screen.getByLabelText('最初の管理者のメールアドレス'), { target: { value: 'manager@example.local' } });
    };
    fill();
    fireEvent.click(submit);
    await screen.findByText('作成結果を確認できません。この画面を閉じず、入力内容を変えずに再送信して結果をご確認ください。');
    fireEvent.click(submit);
    await screen.findByTestId('temporary-password');
    await waitFor(() => expect((submit as HTMLButtonElement).disabled).toBe(false));
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
    fill();
    fireEvent.click(submit);
    await waitFor(() => expect(keys).toHaveLength(3));
    expect(keys[2]).not.toBe(keys[1]);
    expect(requestIds.every(Boolean)).toBe(true);
    expect(new Set(requestIds).size).toBe(3);
  });

  it.each([
    ['mock', 'シミュレーション送信'],
    ['oci_email_delivery_https', '実送信'],
    ['invalid', '確認できません'],
  ])('shows %s only in the platform console', async (mode, label) => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const payload = url.endsWith('/api/platform/auth/me')
        ? { admin: { platform_admin_id: 'admin-1', email_masked: 'r***t@example.local' } }
        : url.endsWith('/api/platform/tenants')
          ? []
          : { mode };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }));
    render(<PlatformPage />);
    await waitFor(() => expect(screen.getByTestId('platform-mail-mode').textContent).toBe(label));
  });

});

const deletionSubscription = {
  plan: 'manual', status: 'trial', start_at: '2026-01-01T00:00:00.000Z',
  end_at: '2027-01-01T00:00:00.000Z', version: 1,
} satisfies NonNullable<PlatformTenantSummary['subscription']>;

const deletionTenant: PlatformTenantSummary = {
  tenant_code: '10PDTEST01', name: 'Synthetic Tenant', status: 'active',
  created_at: '2026-01-01T00:00:00.000Z', platform_version: 1,
  location_limit: 1, location_count: 0,
  subscription: deletionSubscription,
  manager: { email_masked: 'm***r@example.local', status: 'active' },
  recent_platform_operation: null,
};

function mockPlatformDeletion(environment: 'production' | 'staging',
  tenant: PlatformTenantSummary = deletionTenant, deleteResponse?: (password: string) => Promise<Response>) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
      status, headers: { 'content-type': 'application/json' },
    });
    if (url.endsWith('/api/platform/auth/me')) return json({ admin: { platform_admin_id: 'admin-1', email_masked: 'a***n@example.local' } });
    if (url.endsWith('/api/platform/auth/environment')) return json({ environment, deletion_enabled: true });
    if (url.endsWith('/api/platform/auth/mail-mode')) return json({ mode: 'mock' });
    if (url.endsWith('/api/platform/tenants')) return json([tenant]);
    if (url.endsWith('/delete') && init?.method === 'POST') {
      return deleteResponse
        ? deleteResponse((JSON.parse(init.body as string) as { password: string }).password)
        : json({ tenant_code: tenant.tenant_code, status: 'pending_delete',
          deleted_at: '2026-10-20T00:00:00.000Z', purge_after: '2027-10-20T00:00:00.000Z' });
    }
    return json({});
  });
}

describe('platform tenant deletion UI', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('presents Japanese subscription labels while keeping the original form values', async () => {
    vi.stubGlobal('fetch', mockPlatformDeletion('staging'));
    render(<PlatformPage />);
    await screen.findByRole('button', { name: 'テナントを削除' });
    expect(screen.getByRole('option', { name: '契約中' }).getAttribute('value')).toBe('active');
    expect(screen.getByRole('option', { name: 'トライアル' }).getAttribute('value')).toBe('trial');
    expect(screen.getByText('利用中')).toBeTruthy();
    expect(screen.getByText('トライアル中')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'トライアル' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '一時停止中' })).toBeTruthy();
    expect(screen.getByText(/現在の時刻より後.*現在の時刻と同じか、それより前/)).toBeTruthy();
    expect(screen.getByRole('link', { name: '運営操作履歴' })).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/manual|active|trial|can_send|location_limit|tenant_code|start_at|end_at|mock/);
  });

  it('shows Production target and password confirmation without persisting it', async () => {
    const fetchMock = mockPlatformDeletion('production');
    vi.stubGlobal('fetch', fetchMock);
    render(<PlatformPage />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'テナントを削除' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'テナントを削除' }));
    expect(screen.getByRole('dialog').textContent).toContain('Synthetic Tenant');
    expect(screen.getByRole('dialog').textContent).toContain('10PDTEST01');
    expect(screen.getByRole('dialog').textContent).toContain('本番環境');
    expect(screen.getByRole('dialog').textContent).toContain('保存期限を過ぎた記録は直ちに削除対象に戻ります');
    const password = screen.getByLabelText('削除確認用パスワード') as HTMLInputElement;
    fireEvent.change(password, { target: { value: 'synthetic-secret' } });
    fireEvent.click(screen.getByRole('button', { name: '削除を確定' }));
    await waitFor(() => expect(password.value).toBe(''));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/delete'))).toBe(true));
    expect(await screen.findByText(/の利用を停止しました。復元期限を過ぎると完全に削除されます。/)).toBeTruthy();
    const call = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/delete'));
    expect(JSON.parse((call?.[1] as RequestInit).body as string)).toEqual({ password: 'synthetic-secret' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(localStorage.length).toBe(0);
  });

  it('keeps a wrong-password result unsucceeded and clears the field', async () => {
    vi.stubGlobal('fetch', mockPlatformDeletion('production', deletionTenant, async () =>
      new Response(JSON.stringify({ code: 'PLATFORM_DELETE_PASSWORD_INVALID', message: 'Wrong password' }),
        { status: 403, headers: { 'content-type': 'application/json' } })));
    render(<PlatformPage />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'テナントを削除' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'テナントを削除' }));
    const password = screen.getByLabelText('削除確認用パスワード') as HTMLInputElement;
    fireEvent.change(password, { target: { value: 'wrong' } });
    fireEvent.click(screen.getByRole('button', { name: '削除を確定' }));
    await waitFor(() => expect(password.value).toBe(''));
    await waitFor(() => expect(screen.getByRole('dialog').textContent).toContain('管理者パスワードが正しくないため、削除しませんでした。'));
    expect(screen.getByRole('button', { name: 'キャンセル' }).hasAttribute('disabled')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'キャンセル' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText('管理者パスワードが正しくないため、削除しませんでした。')).toBeNull();
    expect(screen.queryByText(/の利用を停止しました。復元期限を過ぎると完全に削除されます。画面に表示される復元期限/)).toBeNull();
  });

  it('keeps the immediate, irreversible Staging deletion notice', async () => {
    vi.stubGlobal('fetch', mockPlatformDeletion('staging', deletionTenant, async () =>
      Response.json({ status: 'deleted', tenant_code: deletionTenant.tenant_code })));
    render(<PlatformPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'テナントを削除' }));
    fireEvent.change(screen.getByLabelText('削除確認用パスワード'), { target: { value: 'synthetic-secret' } });
    fireEvent.click(screen.getByRole('button', { name: '削除を確定' }));
    expect(await screen.findByText('検証環境のテナント 10PDTEST01 のデータを削除しました。復元できません。')).toBeTruthy();
    expect(screen.queryByText(/復元期限を過ぎると完全に削除/)).toBeNull();
  });

  it('shows Staging as irreversible and never offers restore', async () => {
    vi.stubGlobal('fetch', mockPlatformDeletion('staging', {
      ...deletionTenant, status: 'staging_deleting', subscription: { ...deletionSubscription, status: 'suspended' },
    }));
    render(<PlatformPage />);
    await waitFor(() => expect(screen.getByRole('button', { name: '削除を再試行' })).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'テナントを復元' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '削除を再試行' }));
    expect(screen.getByRole('dialog').textContent).toContain('復元できません');
  });

  it.each([
    { action: 'platform.tenant.staging_delete_started', result: 'success',
      created_at: new Date().toISOString(), label: '削除中', retry: false },
    { action: 'platform.tenant.staging_delete', result: 'failure',
      created_at: new Date().toISOString(), label: '削除に失敗しました', retry: true },
    { action: 'platform.tenant.staging_delete_started', result: 'success',
      created_at: '2020-01-01T00:00:00.000Z', label: '削除結果を確認できません', retry: true },
  ])('distinguishes staging cleanup: $label', async (operation) => {
    vi.stubGlobal('fetch', mockPlatformDeletion('staging', {
      ...deletionTenant, status: 'staging_deleting',
      subscription: { ...deletionSubscription, status: 'suspended' },
      recent_platform_operation: { audit_id: 'synthetic-audit', ...operation },
    }));
    render(<PlatformPage />);
    await waitFor(() => expect(screen.getByText(new RegExp(operation.label))).toBeTruthy());
    expect(Boolean(screen.queryByRole('button', { name: '削除を再試行' }))).toBe(operation.retry);
    expect(screen.getByRole('button', { name: '削除状況を更新' })).toBeTruthy();
  });

  it('sends one deletion request when confirm is clicked twice', async () => {
    let finish: ((response: Response) => void) | undefined;
    const pendingResponse = new Promise<Response>((resolve) => { finish = resolve; });
    const fetchMock = mockPlatformDeletion('production', deletionTenant, () => pendingResponse);
    vi.stubGlobal('fetch', fetchMock);
    render(<PlatformPage />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'テナントを削除' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'テナントを削除' }));
    fireEvent.change(screen.getByLabelText('削除確認用パスワード'), { target: { value: 'synthetic-secret' } });
    fireEvent.click(screen.getByRole('button', { name: '削除を確定' }));
    fireEvent.click(screen.getByRole('button', { name: '削除を確定' }));
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/delete'))).toHaveLength(1);
    finish?.(new Response(JSON.stringify({ tenant_code: deletionTenant.tenant_code,
      status: 'pending_delete', purge_after: '2027-10-20T00:00:00.000Z' }),
      { status: 200, headers: { 'content-type': 'application/json' } }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('offers Production restoration before the deadline', async () => {
    const pendingTenant = { ...deletionTenant, status: 'pending_delete',
      purge_after: '2099-01-01T00:00:00.000Z',
      subscription: { ...deletionSubscription, status: 'suspended' } };
    const base = mockPlatformDeletion('production', pendingTenant);
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/restore')) return new Response(JSON.stringify(deletionTenant), {
        status: 201, headers: { 'content-type': 'application/json' },
      });
      return base(url, init);
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<PlatformPage />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'テナントを復元' })).toBeTruthy());
    expect(screen.getByText(/最終的にサーバーの時刻で判定されます/)).toBeTruthy();
    expect(screen.getByText('利用停止中')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'テナントを復元' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/restore'))).toBe(true));
    await waitFor(() => expect(screen.getByText(/復元しました。契約期間は以前のままです/)).toBeTruthy());
  });

  it('hides expired Production restore and handles network uncertainty', async () => {
    const expiredTenant = { ...deletionTenant, status: 'pending_delete',
      purge_after: '2020-01-01T00:00:00.000Z',
      subscription: { ...deletionSubscription, status: 'suspended' } };
    vi.stubGlobal('fetch', mockPlatformDeletion('production', expiredTenant));
    render(<PlatformPage />);
    await waitFor(() => expect(screen.getByText(/復元期限を過ぎたため、復元できません/)).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'テナントを復元' })).toBeNull();
    cleanup();
    const fetchMock = mockPlatformDeletion('staging', deletionTenant, async () => { throw new TypeError('offline'); });
    vi.stubGlobal('fetch', fetchMock);
    render(<PlatformPage />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'テナントを削除' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'テナントを削除' }));
    const password = screen.getByLabelText('削除確認用パスワード') as HTMLInputElement;
    fireEvent.change(password, { target: { value: 'synthetic-secret' } });
    fireEvent.click(screen.getByRole('button', { name: '削除を確定' }));
    await waitFor(() => expect(screen.getByRole('dialog').textContent).toContain('処理結果を確認できません'));
    expect(password.value).toBe('');
    expect(screen.queryByText(/データを削除しました/)).toBeNull();
  });
});
