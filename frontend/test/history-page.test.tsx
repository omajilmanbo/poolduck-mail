import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import HomePage, {
  cancellationSecondsRemaining,
  historyItemToRecord,
  shouldPollHistory,
} from '../app/page';
import type { ScanHistoryItem } from '../src/api/client';

const locationId = '44444444-4444-4444-8444-444444444444';
const subscriptionPlan = 'manual';
const expiryDate = new Date('2026-12-31T00:00:00.000Z').toLocaleDateString('ja-JP', {
  year: 'numeric', month: '2-digit', day: '2-digit',
});
const statusLabels = { trial: 'トライアル中', active: '契約中', expired: '期限切れ', suspended: '利用停止中' };
const authFailure = 'メール送信の認証に失敗しました。自動再試行は行いません。';
const suppression = 'この宛先への配信は停止されています。自動再試行は行いません。';
const quotaRetry = 'メールの送信数または送信頻度が上限に達しました。自動再試行を待っています。';

describe('history workspace', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    window.localStorage.clear();
    vi.unstubAllGlobals();
  });

  it.each(['operator', 'tenant_manager'] as const)('restores the organization for %s and removes it on logout', async role => {
    const workspace = createWorkspaceFetch({ items: [], next_cursor: null }, { role });
    const name = '合成テスト校 NorthEdge' + 'MixedCase'.repeat(20);
    vi.stubGlobal('fetch', (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/auth/me')) return jsonResponse({ user: { role, tenant_name: name } });
      if (url.endsWith('/api/auth/logout')) return jsonResponse({ status: 'ok' });
      return workspace(input);
    });
    const view = render(<HomePage />);
    expect(screen.queryByText(name)).toBeNull();
    const header = await screen.findByRole('banner');
    expect(within(header).getByText('Poolduck Mail').nextElementSibling?.textContent).toBe(name);
    expect(within(header).getByRole('link', { name: '生徒名簿' }).getAttribute('href')).toBe('/people');
    const classrooms = within(header).queryByRole('link', { name: '教室管理' });
    expect(Boolean(classrooms)).toBe(role === 'tenant_manager');
    const organization = within(header).getByText(name);
    expect(organization.title).toBe(name);
    expect(organization.closest('.uppercase')).toBeNull();
    expect(organization.classList.contains('truncate')).toBe(true);
    view.unmount();
    render(<HomePage />);
    await screen.findByText(name);
    fireEvent.click(screen.getByRole('button', { name: 'ログアウト' }));
    await screen.findByTestId('login-submit');
    expect(document.body.textContent).not.toContain(name);
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);
  });

  it.each([undefined, '', '   '])('omits an unavailable organization (%j) without a code fallback', async tenant_name => {
    const workspace = createWorkspaceFetch({ items: [], next_cursor: null });
    vi.stubGlobal('fetch', (input: RequestInfo | URL) => String(input).endsWith('/api/auth/me')
      ? jsonResponse({ user: { role: 'operator', tenant_code: '10CA000001', tenant_name } })
      : workspace(input));
    render(<HomePage />);
    const header = await screen.findByRole('banner');
    expect(within(header).getByText('Poolduck Mail').nextElementSibling).toBeNull();
    expect(header.textContent).not.toContain('10CA000001');
  });

  it.each(['success', 'failure'])('ignores late identity restoration (%s) after an explicit login', async result => {
    let resolve!: (value: Response) => void;
    const pending = new Promise<Response>(done => { resolve = done; });
    const workspace = createWorkspaceFetch({ items: [], next_cursor: null });
    vi.stubGlobal('fetch', (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/auth/me')) return pending;
      if (url.endsWith('/api/auth/login')) return jsonResponse({ user: {
        role: 'operator', username: 'synthetic', tenant_name: '合成校 NewOrg',
      } });
      return workspace(input);
    });
    render(<HomePage />);
    fireEvent.change(screen.getByTestId('tenant-code-input'), { target: { value: '10CA000002' } });
    fireEvent.change(screen.getByTestId('identifier-input'), { target: { value: 'synthetic' } });
    fireEvent.change(screen.getByTestId('password-input'), { target: { value: 'local-fixture' } });
    fireEvent.click(screen.getByTestId('login-submit'));
    await screen.findByText('合成校 NewOrg');
    await act(async () => {
      resolve(jsonResponse({ user: { role: 'tenant_manager', tenant_name: '合成校 OldOrg' } }, result === 'success' ? 200 : 403));
    });
    expect(screen.getByText('合成校 NewOrg')).toBeTruthy();
    expect(screen.queryByText('合成校 OldOrg')).toBeNull();
    expect(screen.queryByRole('link', { name: 'アカウント管理' })).toBeNull();
  });

  it.each(['operator', 'tenant_manager'] as const)('opens bulk mail independently of the scan location for %s', async (role) => {
    vi.stubGlobal('fetch', createWorkspaceFetch({ items: [], next_cursor: null }, {
      role, getBulkAvailability: () => jsonResponse({ available: true }),
    }));
    render(<HomePage />);
    const entry = await screen.findByRole('link', { name: '一斉メール' });
    expect(entry.getAttribute('href')).toBe('/bulk-mail');
    expect(entry.previousElementSibling?.getAttribute('href')).toBe('/people');
  });

  it.each([false, undefined])('hides the bulk entry when availability is %s', async (available) => {
    vi.stubGlobal('fetch', createWorkspaceFetch({ items: [], next_cursor: null }, {
      getBulkAvailability: () => jsonResponse({ available }),
    }));
    render(<HomePage />);
    await waitFor(() => expect(screen.getByTestId('license-status').textContent).toBe('契約中'));
    expect(screen.queryByRole('link', { name: '一斉メール' })).toBeNull();
  });

  it('labels a stopped location consistently while history remains accessible', async () => {
    const fetch = createWorkspaceFetch({ items: [], next_cursor: null });
    vi.stubGlobal('fetch', (input: RequestInfo | URL) => String(input).endsWith('/api/locations')
      ? jsonResponse([{ location_id: locationId, location_code: 'OFFICE-A', location_name: 'Office', is_active: false }])
      : fetch(input));
    render(<HomePage />);
    await screen.findByText('この教室は現在、利用停止中です。履歴は閲覧できます。');
    expect(screen.getByRole('option', { name: 'Office / OFFICE-A（停止中）' })).toBeTruthy();
    expect((screen.getByTestId('scan-submit') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole('table', { name: 'スキャン履歴' })).toBeTruthy();
  });

  it('keeps the scan workspace ready while availability is delayed or unreachable', async () => {
    let fail!: (cause: Error) => void;
    const pending = new Promise<Response>((_, reject) => { fail = reject; });
    const capability = vi.fn(() => pending);
    vi.stubGlobal('fetch', createWorkspaceFetch({ items: [], next_cursor: null }, { getBulkAvailability: capability }));
    render(<HomePage />);
    await waitFor(() => expect(capability).toHaveBeenCalled());
    const scan = await screen.findByTestId('scan-code-input');
    await waitFor(() => expect((scan as HTMLInputElement).disabled).toBe(false));
    expect(screen.queryByRole('link', { name: '一斉メール' })).toBeNull();
    await act(async () => { fail(new Error('optional endpoint unavailable')); });
    expect((scan as HTMLInputElement).disabled).toBe(false);
    expect(screen.getByTestId('license-status').textContent).toBe('契約中');
    expect(screen.queryByRole('link', { name: '一斉メール' })).toBeNull();
    expect(screen.queryByText(/サーバーに接続できません/)).toBeNull();
  });

  it('ignores late bulk availability from the previous tenant after signing into the next one', async () => {
    let finish!: (value: Response) => void;
    const previous = new Promise<Response>((resolve) => { finish = resolve; });
    const capability = vi.fn().mockReturnValueOnce(previous).mockResolvedValueOnce(jsonResponse({ available: false }));
    const workspace = createWorkspaceFetch({ items: [], next_cursor: null }, { getBulkAvailability: capability });
    vi.stubGlobal('fetch', (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/auth/me')) return jsonResponse({ user: { role: 'operator', tenant_name: '合成校 Alpha' } });
      if (url.endsWith('/api/auth/logout')) return jsonResponse({ status: 'ok' });
      if (url.endsWith('/api/auth/login')) return jsonResponse({ user: {
        tenant_name: '合成校 Beta',
        user_id: 'operator-b', tenant_code: '10CA000002', username: 'synthetic-b', role: 'operator',
      } });
      return workspace(input);
    });
    render(<HomePage />);
    await waitFor(() => expect(capability).toHaveBeenCalledTimes(1));
    expect(screen.getByText('合成校 Alpha')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'ログアウト' }));
    fireEvent.change(await screen.findByTestId('tenant-code-input'), { target: { value: '10CA000002' } });
    fireEvent.change(screen.getByTestId('identifier-input'), { target: { value: 'synthetic-b' } });
    fireEvent.change(screen.getByTestId('password-input'), { target: { value: 'local-fixture' } });
    fireEvent.click(screen.getByTestId('login-submit'));
    await waitFor(() => expect(capability).toHaveBeenCalledTimes(2));
    expect(screen.getByText('合成校 Beta')).toBeTruthy();
    expect(screen.queryByText('合成校 Alpha')).toBeNull();
    await act(async () => { finish(jsonResponse({ available: true })); });
    expect(screen.queryByRole('link', { name: '一斉メール' })).toBeNull();
    expect(screen.getByTestId('license-status').textContent).toBe('契約中');
  });

  it.each([
    ['expired', 'operator', '契約の有効期限が切れています。', '管理者'],
    ['expired', 'tenant_manager', '契約の有効期限が切れています。', '運営窓口'],
    ['suspended', 'operator', 'ご利用を停止しています。', '管理者'],
    ['suspended', 'tenant_manager', 'ご利用を停止しています。', '運営窓口'],
  ] as const)('shows %s subscription guidance for %s alongside the safe history reason', async (
    status, role, reason, contact,
  ) => {
    const failureReason = '系统未通过邮件服务的发信认证，本次任务不会自动重试';
    const failedScan = historyItem('failed', failureReason);
    vi.stubGlobal('fetch', createWorkspaceFetch({ items: [failedScan], next_cursor: null }, {
      role,
      getLicense: () => licenseResponse(status, false),
    }));
    render(<HomePage />);

    await waitFor(() => expect(screen.getByTestId('license-status').textContent).toBe(statusLabels[status]));
    expect(screen.queryByText(subscriptionPlan)).toBeNull();
    expect(screen.getByText('契約状況')).toBeTruthy();
    expect(screen.getByText('メール送信')).toBeTruthy();
    expect(screen.queryByText('有効期限') !== null).toBe(role === 'tenant_manager');
    expect(screen.queryByText(expiryDate, { exact: false }) !== null).toBe(role === 'tenant_manager');
    expect(document.body.textContent).not.toMatch(/can_send|manual|\b(?:plan|active|trial|expired|suspended|true|false)\b/);
    expect(screen.getByText('送信不可')).toBeTruthy();
    expect(screen.getByText(`${reason}スキャンとメール送信はできません。${contact}にお問い合わせください。`)).not.toBeNull();
    expect((screen.getByTestId('scan-code-input') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByTestId('scan-submit') as HTMLButtonElement).disabled).toBe(true);
    const history = screen.getByRole('table', { name: 'スキャン履歴' });
    expect(await within(history).findByRole('cell', { name: 'History Person' })).not.toBeNull();
    expect(within(history).getByText(authFailure)).not.toBeNull();
  });

  it.each([
    ['trial', 'operator'],
    ['active', 'operator'],
    ['trial', 'tenant_manager'],
    ['active', 'tenant_manager'],
  ] as const)('allows scan entry for a sendable %s subscription as %s', async (status, role) => {
    vi.stubGlobal('fetch', createWorkspaceFetch({ items: [], next_cursor: null }, {
      role,
      getLicense: () => role === 'tenant_manager' ? licenseResponse(status, true) : jsonResponse({ status, can_send: true }),
    }));
    render(<HomePage />);

    await waitFor(() => expect(screen.getByTestId('license-status').textContent).toBe(statusLabels[status]));
    expect(screen.queryByText(subscriptionPlan)).toBeNull();
    expect(screen.getByText('契約状況')).toBeTruthy();
    expect(screen.getByText('メール送信')).toBeTruthy();
    expect(screen.queryByText('有効期限') !== null).toBe(role === 'tenant_manager');
    expect(screen.queryByText(expiryDate, { exact: false }) !== null).toBe(role === 'tenant_manager');
    expect(document.body.textContent).not.toMatch(/can_send|manual|\b(?:plan|active|trial|expired|suspended|true|false)\b/);
    expect(screen.getByText('送信可能')).toBeTruthy();
    const input = screen.getByTestId('scan-code-input') as HTMLInputElement;
    expect(input.disabled).toBe(false);
    fireEvent.change(input, { target: { value: 'E01K0ABC80001' } });
    expect((screen.getByTestId('scan-submit') as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByText(/スキャンとメール送信はできません|にお問い合わせください/)).toBeNull();
  });

  it('keeps scan disabled while the subscription status is loading', async () => {
    vi.stubGlobal('fetch', createWorkspaceFetch({ items: [], next_cursor: null }, {
      getLicense: () => new Promise<Response>(() => {}),
    }));
    render(<HomePage />);

    expect(await screen.findByText('確認中')).toBe(screen.getByTestId('license-status'));
    expect((screen.getByTestId('scan-code-input') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByTestId('scan-submit') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText(/スキャンとメール送信はできません|にお問い合わせください/)).toBeNull();
  });

  it('shows the connection error when the subscription status request fails', async () => {
    vi.stubGlobal('fetch', createWorkspaceFetch({ items: [], next_cursor: null }, {
      getLicense: () => Promise.reject(new TypeError('Failed to fetch')),
    }));
    render(<HomePage />);

    expect(await screen.findByText(/サーバーに接続できません/)).not.toBeNull();
    expect((screen.getByTestId('scan-code-input') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByTestId('scan-submit') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText(/スキャンとメール送信はできません|にお問い合わせください/)).toBeNull();
  });

  it('discards a previous tenant’s late subscription response after switching tenants', async () => {
    let resolvePreviousLicense!: (response: Response) => void;
    const previousLicense = new Promise<Response>((resolve) => { resolvePreviousLicense = resolve; });
    const workspaceFetch = createWorkspaceFetch({ items: [], next_cursor: null }, { role: 'tenant_manager' });
    let licenseRequests = 0;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/license/check')) {
        return ++licenseRequests === 1 ? previousLicense : licenseResponse('suspended', false);
      }
      if (url.endsWith('/api/auth/logout')) return jsonResponse({ status: 'ok' });
      if (url.endsWith('/api/auth/login')) {
        return jsonResponse({ user: { tenant_code: '10CA000002', email: 'manager-b@example.local', role: 'tenant_manager' } });
      }
      return workspaceFetch(input);
    });
    render(<HomePage />);

    const logout = await screen.findByRole('button', { name: 'ログアウト' });
    await waitFor(() => expect(licenseRequests).toBe(1));
    fireEvent.click(logout);
    fireEvent.change(await screen.findByTestId('tenant-code-input'), { target: { value: '10CA000002' } });
    fireEvent.change(screen.getByTestId('identifier-input'), { target: { value: 'manager-b@example.local' } });
    fireEvent.change(screen.getByTestId('password-input'), { target: { value: 'synthetic-password' } });
    fireEvent.click(screen.getByTestId('login-submit'));
    await screen.findByText('利用停止中');

    await act(async () => {
      resolvePreviousLicense(jsonResponse({ status: 'active', can_send: true, plan: 'previous-tenant-plan' }));
    });

    expect(screen.queryByText('previous-tenant-plan')).toBeNull();
    expect(screen.queryByText(subscriptionPlan)).toBeNull();
    expect(screen.getByTestId('license-status').textContent).toBe('利用停止中');
    expect((screen.getByTestId('scan-code-input') as HTMLInputElement).disabled).toBe(true);
  });

  it('loads persisted history after restoring a session', async () => {
    vi.stubGlobal('fetch', createWorkspaceFetch({ items: [historyItem('sent')], next_cursor: null }));
    render(<HomePage />);

    expect(await screen.findByText('01K0ABC80001')).not.toBeNull();
    const historyTable = screen.getByRole('table', { name: 'スキャン履歴' });
    expect(within(historyTable).getByRole('columnheader', { name: '生徒名' })).not.toBeNull();
    expect(within(historyTable).queryByRole('columnheader', { name: 'location' })).toBeNull();
    expect(within(historyTable).getByRole('cell', { name: 'History Person' })).not.toBeNull();
    expect(screen.getByTestId('scan-action').textContent).toContain('入室');
    expect(screen.queryByText('有効期限')).toBeNull();
    expect(screen.getByTestId('mail-status').textContent).toContain('送信済み');
  });

  it('shows safe rejection reasons and clears the retry message when the job is sent', async () => {
    const quotaReason = '邮件服务因配额或频率限制拒绝了本次发送，等待自动重试';
    const authReason = '系统未通过邮件服务的发信认证，本次任务不会自动重试';
    const suppressedReason = '邮件服务已停止向该收件地址投递，本次任务不会自动重试';
    const queued = historyItem('queued', quotaReason);
    const authRejected = {
      ...historyItem('failed', authReason),
      scan_event_id: 'auth-rejected-scan',
      person_name: 'Authentication Rejected Person',
    };
    const suppressed = {
      ...historyItem('failed', suppressedReason),
      scan_event_id: 'suppressed-scan',
      person_name: 'Suppressed Person',
    };
    let retried = false;
    vi.stubGlobal('fetch', createWorkspaceFetch(() => ({
      items: [retried ? historyItem('sent') : queued, authRejected, suppressed],
      next_cursor: null,
    })));
    render(<HomePage />);

    const queuedRow = await screen.findByRole('row', { name: /History Person/ });
    const authRejectedRow = screen.getByRole('row', { name: /Authentication Rejected Person/ });
    const suppressedRow = screen.getByRole('row', { name: /Suppressed Person/ });
    expect(within(queuedRow).getByText(quotaRetry)).not.toBeNull();
    expect(within(queuedRow).getByTestId('mail-status').textContent).toBe('送信処理待ち');
    const terminalRows = [[authRejectedRow, authFailure], [suppressedRow, suppression]] as const;
    for (const [row, reason] of terminalRows) {
      expect(within(row).getByText(reason)).not.toBeNull();
      expect(within(row).getByTestId('mail-status').textContent).toBe('送信失敗');
      expect(within(row).queryByText(/自動再試行を待っています/)).toBeNull();
    }

    retried = true;
    fireEvent.click(screen.getByTestId('history-refresh'));
    await within(queuedRow).findByText('送信済み');
    expect(screen.queryByText(quotaRetry)).toBeNull();
    for (const [row, reason] of terminalRows) {
      expect(within(row).getByText(reason)).not.toBeNull();
    }
  });

  it('keeps wire values out of labels, options and tooltips, even for unknown responses', async () => {
    const item = historyItem('failed', '服务端错误 secret@example.invalid');
    vi.stubGlobal('fetch', createWorkspaceFetch({ items: [item], next_cursor: null }, {
      getLicense: () => licenseResponse('internal_status', false),
    }));
    render(<HomePage />);
    await screen.findByText('History Person');
    expect(screen.getByTestId('license-status').textContent).toBe('状態不明');
    const options = (id: string) => Array.from((screen.getByTestId(id) as HTMLSelectElement).options,
      option => [option.value, option.text]);
    expect(options('history-status-filter')).toEqual([
      ['', 'すべての状態'], ['waiting', '送信待ち'], ['queued', '送信処理待ち'], ['processing', '送信中'],
      ['sent', '送信済み'], ['failed', '送信失敗'], ['canceled', 'キャンセル済み'], ['delivery_unknown', '送信結果不明'],
    ]);
    expect(options('history-action-filter')).toEqual([['', 'すべての区分'], ['entry', '入室'], ['exit', '退室']]);
    const labels = Array.from(document.querySelectorAll('[title], [placeholder], [aria-label]'),
      element => ['title', 'placeholder', 'aria-label'].map(key => element.getAttribute(key)).join(' '));
    expect([document.body.textContent, ...labels].join(' ')).not.toMatch(
      /internal_status|person_action_code|person_code|scan_code|can_send|服务端错误|secret@example|delivery_unknown|manual/,
    );
  });

  it('keeps login labels and rejected credentials free of server details', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ code: 'LOGIN_FAILED', message: '内部错误 tenant_code', user: { tenant_name: '合成校 Denied' } }, 401)));
    render(<HomePage />);
    const tenantCode = screen.getByLabelText('テナントコード');
    expect(tenantCode.getAttribute('title')).toBe('テナントコードを半角英数字10文字で入力してください。');
    fireEvent.change(tenantCode, { target: { value: '10CA000001' } });
    fireEvent.change(screen.getByLabelText('ユーザー名またはメールアドレス'), { target: { value: 'synthetic' } });
    fireEvent.change(screen.getByLabelText('パスワード'), { target: { value: 'synthetic' } });
    fireEvent.click(screen.getByRole('button', { name: 'ログイン' }));
    await screen.findByText('ログインできませんでした。テナントコードとログイン情報を確認してください。');
    expect(document.body.textContent).not.toMatch(/内部错误|tenant_code|password|LOGIN_FAILED|localhost|sandbox|合成校 Denied/);
  });

  it.each([
    ['ACTION_CODE_INVALID', '入退室コードが正しくありません。'],
    ['SCAN_CODE_NOT_MAPPED', 'この教室では利用できないコードです。'],
    ['LOCATION_INACTIVE', 'この教室は現在、利用停止中です。'],
    ['SCAN_ACTION_CONFLICT', '今回は記録されませんでした。直前の10秒間に、同じ生徒の入退室が逆の区分で記録されています。'],
    ['UNEXPECTED_CODE', '入力内容を確認してください。'],
  ])('shows a safe Japanese scan rejection for %s', async (code, expected) => {
    const fetch = createWorkspaceFetch({ items: [], next_cursor: null });
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => String(input).endsWith('/api/scan-events')
      ? jsonResponse({ code, message: '服务端错误 person_code' }, 400) : fetch(input));
    render(<HomePage />);
    await screen.findByText('スキャン履歴はありません');
    fireEvent.change(screen.getByTestId('scan-code-input'), { target: { value: 'E01K0ABC80001' } });
    fireEvent.click(screen.getByTestId('scan-submit'));
    await screen.findByText(expected, { exact: false });
    expect(document.body.textContent).not.toContain(code);
    expect(document.body.textContent).not.toMatch(/服务端错误|person_code/);
  });

  it('shows an empty history state', async () => {
    vi.stubGlobal('fetch', createWorkspaceFetch({ items: [], next_cursor: null }));
    render(<HomePage />);
    const table = await screen.findByRole('table', { name: 'スキャン履歴' });
    const empty = await within(table).findByRole('cell', { name: 'スキャン履歴はありません' });
    expect(empty.getAttribute('colspan')).toBe('5');
  });

  it('keeps the status and actionable reason without displaying mail task identifiers or the generic failure message', async () => {
    const generic = historyItem('failed');
    const reason = '邮件服务已停止向该收件地址投递，本次任务不会自动重试';
    const specific = { ...historyItem('failed', reason), scan_event_id: 'specific-failure' };
    vi.stubGlobal('fetch', createWorkspaceFetch({ items: [generic, specific], next_cursor: null }));
    render(<HomePage />);

    const table = within(await screen.findByRole('table', { name: 'スキャン履歴' }));
    const [genericStatus, specificStatus] = await table.findAllByTestId('mail-status');
    expect(genericStatus.textContent).toBe('送信失敗');
    expect(specificStatus.parentElement?.textContent).toContain(suppression);
    expect(table.getAllByRole('columnheader').map(header => header.textContent))
      .toEqual(['生徒名', '生徒コード', '入退室区分', '日時', '送信状況']);
    expect(table.getAllByRole('cell', { name: '01K0ABC80001' })).toHaveLength(2);
    expect(table.queryByText('66666666-6666-4666-8666-666666666666')).toBeNull();
    expect(table.queryByText('邮件发送失败')).toBeNull();
  });

  it('shows the server warning on a filtered row and clears its evidence when access is revoked', async () => {
    let revoked = false;
    const exit = { ...historyItem('sent'), action: 'exit' as const, effective_action: 'exit' as const, same_action_warning: {
      previous_scan_event_id: 'previous-exit', previous_received_at: '2026-07-19T23:59:55Z',
    } };
    vi.stubGlobal('fetch', createWorkspaceFetch((url) => {
      if (revoked) return { status: 403 };
      return { items: url.searchParams.has('status') ? [exit] : [], next_cursor: null };
    }));
    render(<HomePage />);
    await screen.findByText('スキャン履歴はありません');
    fireEvent.change(screen.getByTestId('history-status-filter'), { target: { value: 'sent' } });
    expect(await screen.findByText('退室が続けて記録されました。')).not.toBeNull();
    const previous = screen.getByText('前回のスキャン');
    fireEvent.click(previous);
    expect(previous.parentElement?.textContent).toContain('入室のスキャン漏れや、コードの取り違え');
    expect(previous.parentElement?.querySelector('time')?.dateTime).toBe('2026-07-19T23:59:55Z');
    expect(screen.queryByText('previous-exit')).toBeNull();
    revoked = true;
    fireEvent.click(screen.getByTestId('history-refresh'));
    await screen.findByText('この教室のスキャン履歴を閲覧する権限がありません。');
    expect(screen.queryByText('前回のスキャン')).toBeNull();
  });

  it.each([
    ['sent', 'exit', 'person_action_code', '退室'],
    ['sent', 'unknown', 'legacy_unknown', '区分不明'],
    ['canceled', 'exit', 'person_action_code', '退室'],
  ] as const)('renders %s history with original action %s', async (status, action, source, label) => {
    const item = historyItem(status);
    item.action = action;
    item.effective_action = status === 'canceled' ? null : action;
    item.action_source = source;
    if (item.mail_job) {
      item.mail_job.action = action;
    }
    vi.stubGlobal('fetch', createWorkspaceFetch({ items: [item], next_cursor: null }));
    render(<HomePage />);

    const cell = await screen.findByTestId('scan-action');
    expect(cell.textContent).toContain(label);
    expect(cell.querySelector('[title]')?.getAttribute('title')).toBe(
      source === 'legacy_unknown' ? '記録方法不明' : '入退室コードのスキャン',
    );
  });

  it('shows a safe network error when history loading fails', async () => {
    vi.stubGlobal('fetch', createWorkspaceFetch(new TypeError('Failed to fetch')));
    render(<HomePage />);
    expect(await screen.findByText(/サーバーに接続できません/)).not.toBeNull();
  });

  it('clears an expired session when history returns 401', async () => {
    vi.stubGlobal('fetch', createWorkspaceFetch({ status: 401 }));
    render(<HomePage />);

    await waitFor(() => expect(screen.getByTestId('login-submit')).not.toBeNull());
    expect(window.localStorage.getItem('poolduck.accessToken')).toBeNull();
  });

  it('polls only pending records and stops at final status or the attempt cap', () => {
    const queued = historyItemToRecord(historyItem('queued'));
    const processing = historyItemToRecord(historyItem('processing'));
    const sent = historyItemToRecord(historyItem('sent'));

    expect(shouldPollHistory([queued], 0)).toBe(true);
    expect(shouldPollHistory([processing], 9)).toBe(true);
    expect(shouldPollHistory([sent], 0)).toBe(false);
    expect(shouldPollHistory([queued], 10)).toBe(false);
  });

  it('uses a fallback when historical person name is unavailable', () => {
    const item = historyItem('sent');
    item.person_name = null;

    expect(historyItemToRecord(item).personName).toBe('-');
  });

  it('uses server offset for countdown and never extends a slept or skewed client deadline', () => {
    const clientNow = new Date('2026-07-20T02:02:04.000Z').getTime();
    const serverNow = new Date('2026-07-20T01:02:04.000Z').getTime();
    const offset = serverNow - clientNow;

    expect(
      cancellationSecondsRemaining(
        '2026-07-20T01:02:13.000Z',
        offset,
        clientNow,
      ),
    ).toBe(9);
    expect(
      cancellationSecondsRemaining(
        '2026-07-20T01:02:13.000Z',
        offset,
        clientNow + 10_000,
      ),
    ).toBe(0);
  });

  it.each([
    { can_cancel: false, cancel_until: '2026-07-20T01:02:13.000Z', label: '取り消し不可' },
    { can_cancel: true, cancel_until: '2026-07-20T01:02:04.000Z', label: '取消期間終了' },
  ])('does not advertise cancellation when $label', async ({ can_cancel, cancel_until, label }) => {
    const waiting = { ...historyItem('waiting'), can_cancel, cancel_until };
    vi.stubGlobal('fetch', createWorkspaceFetch({ items: [waiting], next_cursor: null }));
    render(<HomePage />);
    const button = await screen.findByTestId('scan-cancel') as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.textContent).toBe(label);
    expect(screen.getByTestId('mail-status').textContent).toBe('送信待ち');
  });

  it('shows cancellation result unknown and refreshes instead of claiming success', async () => {
    vi.stubGlobal(
      'fetch',
      createWorkspaceFetch(
        { items: [historyItem('waiting')], next_cursor: null },
        { cancelError: new TypeError('Failed to fetch') },
      ),
    );
    render(<HomePage />);

    const cancel = await screen.findByTestId('scan-cancel');
    expect(screen.getByTestId('mail-status').textContent).toBe('送信待ち（取消期間中）');
    fireEvent.click(cancel);
    expect(cancel.textContent).toBe('取り消し中…');
    expect(screen.getByTestId('mail-status').textContent).toBe('送信待ち');

    expect(
      await screen.findByText('キャンセル結果を確認できませんでした。最新の状態を確認しています。'),
    ).not.toBeNull();
    expect(screen.getByTestId('mail-status').textContent).toContain('送信待ち');
    expect(screen.getByTestId('mail-status').textContent).not.toContain('キャンセル済み');
  });

  it('shows at most 25 records and moves through server cursor pages', async () => {
    const first = Array.from({ length: 25 }, (_, index) => namedHistoryItem(index + 1));
    const fetchMock = createWorkspaceFetch((url) => url.searchParams.get('cursor') === 'older'
      ? { items: [namedHistoryItem(26)], next_cursor: null }
      : { items: [...first, namedHistoryItem(99)], next_cursor: 'older' });
    vi.stubGlobal('fetch', fetchMock);
    render(<HomePage />);

    const table = await screen.findByRole('table', { name: 'スキャン履歴' });
    await waitFor(() => expect(within(table).getAllByRole('row')).toHaveLength(26));
    expect(screen.queryByText('Person 99')).toBeNull();
    const firstUrl = new URL(String(fetchMock.mock.calls.find(([input]) => String(input).includes('/api/scan-events?'))?.[0]));
    expect(firstUrl.searchParams.get('limit')).toBe('25');
    expect(firstUrl.searchParams.get('location_id')).toBe(locationId);

    fireEvent.click(screen.getByTestId('history-next'));
    expect(await screen.findByText('Person 26')).not.toBeNull();
    expect(screen.queryByText('Person 1')).toBeNull();
    expect((screen.getByTestId('history-next') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId('history-previous'));
    expect(await screen.findByText('Person 1')).not.toBeNull();
  });

  it('sends status and local-day filters to the server and resets cursor on filter or location changes', async () => {
    const secondLocation = '44444445-4445-4445-8445-444444444445';
    const requests: URL[] = [];
    const fetchMock = createWorkspaceFetch((url) => {
      requests.push(url);
      return {
        items: [namedHistoryItem(requests.length)],
        next_cursor: url.searchParams.has('cursor') ? null : 'older',
      };
    }, { locationIds: [locationId, secondLocation] });
    vi.stubGlobal('fetch', fetchMock);
    render(<HomePage />);

    await screen.findByText('Person 1');
    fireEvent.click(screen.getByTestId('history-next'));
    await screen.findByText('Person 2');
    fireEvent.change(screen.getByTestId('history-status-filter'), { target: { value: 'waiting' } });
    await screen.findByText('Person 3');
    expect(requests.at(-1)?.searchParams.get('status')).toBe('waiting');
    expect(requests.at(-1)?.searchParams.has('cursor')).toBe(false);
    expect(screen.getByText(/1ページ目/)).not.toBeNull();

    fireEvent.change(screen.getByTestId('history-from-filter'), { target: { value: '2026-07-01' } });
    await screen.findByText('Person 4');
    fireEvent.change(screen.getByTestId('history-to-filter'), { target: { value: '2026-07-02' } });
    await screen.findByText('Person 5');
    expect(requests.at(-1)?.searchParams.get('created_from')).toBe(new Date('2026-07-01T00:00:00').toISOString());
    expect(requests.at(-1)?.searchParams.get('created_to')).toBe(new Date('2026-07-02T23:59:59.999').toISOString());

    fireEvent.change(screen.getByTestId('location-select'), { target: { value: secondLocation } });
    await screen.findByText('Person 6');
    expect(requests.at(-1)?.searchParams.get('location_id')).toBe(secondLocation);
    expect(requests.at(-1)?.searchParams.has('cursor')).toBe(false);
    fireEvent.click(screen.getByTestId('history-clear-filters'));
    await screen.findByText('Person 7');
    expect(requests.at(-1)?.searchParams.has('status')).toBe(false);
    expect(requests.at(-1)?.searchParams.has('created_from')).toBe(false);
    expect(requests.at(-1)?.searchParams.has('created_to')).toBe(false);
  });

  it('does not query an inverted date range and shows a permission error for forbidden history', async () => {
    const fetchMock = createWorkspaceFetch((url) => url.searchParams.has('created_from') && url.searchParams.has('created_to')
      ? { status: 403 }
      : { items: [], next_cursor: null });
    vi.stubGlobal('fetch', fetchMock);
    render(<HomePage />);
    await screen.findByText('スキャン履歴はありません');
    fireEvent.change(screen.getByTestId('history-from-filter'), { target: { value: '2026-07-03' } });
    fireEvent.change(screen.getByTestId('history-to-filter'), { target: { value: '2026-07-01' } });
    expect((await screen.findByRole('alert')).textContent).toContain('開始日は終了日以前にしてください。');
    const before = fetchMock.mock.calls.filter(([input]) => String(input).includes('/api/scan-events?')).length;
    fireEvent.change(screen.getByTestId('history-to-filter'), { target: { value: '2026-07-04' } });
    expect(await screen.findByText('この教室のスキャン履歴を閲覧する権限がありません。')).not.toBeNull();
    expect(fetchMock.mock.calls.filter(([input]) => String(input).includes('/api/scan-events?'))).toHaveLength(before + 1);
  });

  it('refreshes and polls only the selected cursor page without appending duplicate records', async () => {
    let olderLoads = 0;
    const waiting = { ...namedHistoryItem(2), ...historyItem('waiting'),
      scan_event_id: 'scan-2', person_name: 'Person 2',
      cancel_until: new Date(Date.now() + 10_000).toISOString() };
    const fetchMock = createWorkspaceFetch((url) => {
      if (!url.searchParams.has('cursor')) return { items: [namedHistoryItem(1)], next_cursor: 'older' };
      olderLoads += 1;
      return { items: [olderLoads < 3 ? waiting : namedHistoryItem(2)], next_cursor: null };
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<HomePage />);
    await screen.findByText('Person 1');
    fireEvent.change(screen.getByTestId('history-action-filter'), { target: { value: 'entry' } });
    await screen.findByText('Person 1');
    fireEvent.click(screen.getByTestId('history-next'));
    await screen.findByText('Person 2');
    fireEvent.click(screen.getByTestId('history-refresh'));
    await waitFor(() => expect(olderLoads).toBeGreaterThanOrEqual(2));
    await waitFor(() => expect(screen.getByTestId('mail-status').textContent).toContain('送信済み'), { timeout: 5_000 });
    const table = screen.getByRole('table', { name: 'スキャン履歴' });
    expect(within(table).getAllByRole('row')).toHaveLength(2);
    expect(screen.queryByText('Person 1')).toBeNull();
    const olderRequests = fetchMock.mock.calls.filter(([input]) =>
      String(input).includes('/api/scan-events?') && new URL(String(input)).searchParams.get('cursor') === 'older');
    expect(olderRequests).toHaveLength(olderLoads);
    expect(olderRequests.every(([input]) => new URL(String(input)).searchParams.get('action') === 'entry')).toBe(true);
  });

  it('keeps cancellation available on a filtered page and reloads that filter after canceling', async () => {
    let canceled = false;
    const waiting = { ...historyItem('waiting'), cancel_until: new Date(Date.now() + 10_000).toISOString() };
    const workspaceFetch = createWorkspaceFetch((url) => ({
      items: url.searchParams.get('status') === 'waiting' && canceled ? [] : [waiting],
      next_cursor: null,
    }));
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/cancel')) canceled = true;
      return workspaceFetch(input);
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<HomePage />);
    await screen.findByTestId('scan-cancel');
    fireEvent.change(screen.getByTestId('history-status-filter'), { target: { value: 'waiting' } });
    const cancel = await screen.findByTestId('scan-cancel');
    expect((cancel as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(cancel);
    await screen.findByText('スキャン履歴はありません');
    const lastHistoryUrl = new URL(String(fetchMock.mock.calls.filter(([input]) => String(input).includes('/api/scan-events?')).at(-1)?.[0]));
    expect(lastHistoryUrl.searchParams.get('status')).toBe('waiting');
    expect(screen.queryByTestId('scan-cancel')).toBeNull();
  });

  it('clears the warning after cancellation even when reloading the page fails', async () => {
    let canceled = false;
    const waiting = { ...historyItem('waiting'), cancel_until: new Date(Date.now() + 10_000).toISOString(),
      same_action_warning: { previous_scan_event_id: 'older-entry', previous_received_at: '2026-07-19T23:59:55Z' } };
    const baseFetch = createWorkspaceFetch(() => canceled ? new TypeError('Failed to fetch') : { items: [waiting], next_cursor: null });
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/cancel')) canceled = true;
      return baseFetch(input);
    });
    render(<HomePage />);
    await screen.findByText('入室が続けて記録されました。');
    fireEvent.click(screen.getByTestId('scan-cancel'));
    expect((await screen.findByRole('alert')).textContent).toContain('サーバーに接続できません');
    expect(screen.getByTestId('mail-status').textContent).toBe('キャンセル済み');
    expect(screen.queryByText('前回のスキャン')).toBeNull();
  });

  it('returns to the first unfiltered page after a new scan so the waiting cancellation stays visible', async () => {
    let created = false;
    const waiting = { ...historyItem('waiting'), scan_event_id: 'new-scan', person_name: 'New Person',
      same_action_warning: { previous_scan_event_id: 'older-entry', previous_received_at: '2026-07-19T23:59:55Z' },
      cancel_until: new Date(Date.now() + 10_000).toISOString() };
    const baseFetch = createWorkspaceFetch((url) => url.searchParams.has('cursor')
      ? { items: [namedHistoryItem(26)], next_cursor: null }
      : { items: created ? [waiting, ...Array.from({ length: 24 }, (_, index) => namedHistoryItem(index + 1))]
        : Array.from({ length: 25 }, (_, index) => namedHistoryItem(index + 1)), next_cursor: 'older' });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/api/scan-events') && init?.method === 'POST') {
        created = true;
        return jsonResponse({ scan_event_id: 'new-scan', action: 'entry', same_action_warning: waiting.same_action_warning });
      }
      return baseFetch(input);
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<HomePage />);
    await screen.findByText('Person 1');
    fireEvent.change(screen.getByTestId('history-action-filter'), { target: { value: 'exit' } });
    await screen.findByText('Person 1');
    fireEvent.change(screen.getByTestId('history-status-filter'), { target: { value: 'sent' } });
    await screen.findByText('Person 1');
    fireEvent.click(screen.getByTestId('history-next'));
    await screen.findByText('Person 26');
    fireEvent.change(screen.getByTestId('scan-code-input'), { target: { value: 'E01K0ABC80001' } });
    fireEvent.click(screen.getByTestId('scan-submit'));
    expect(await screen.findByText('New Person')).not.toBeNull();
    expect(screen.getByRole('status').textContent).toContain('入室を記録しました');
    expect(screen.getAllByText('入室が続けて記録されました。')).toHaveLength(1);
    expect((screen.getByTestId('history-action-filter') as HTMLSelectElement).value).toBe('');
    expect((screen.getByTestId('history-status-filter') as HTMLSelectElement).value).toBe('');
    expect(screen.getByText(/1ページ目/)).not.toBeNull();
    expect((screen.getByTestId('scan-cancel') as HTMLButtonElement).disabled).toBe(false);
    expect(within(screen.getByRole('table', { name: 'スキャン履歴' })).getAllByRole('row')).toHaveLength(26);
  });
});

function createWorkspaceFetch(
  history:
    | { items: ScanHistoryItem[]; next_cursor: string | null }
    | { status: number }
    | TypeError
    | ((url: URL) => { items: ScanHistoryItem[]; next_cursor: string | null } | { status: number } | TypeError),
  {
    cancelError,
    getBulkAvailability = () => jsonResponse({ available: false }),
    locationIds = [locationId],
    getLicense = () => licenseResponse('active', true),
    role = 'operator',
  }: {
    cancelError?: TypeError;
    getBulkAvailability?: () => Response | Promise<Response>;
    locationIds?: string[];
    getLicense?: () => Response | Promise<Response>;
    role?: 'operator' | 'tenant_manager';
  } = {},
) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/api/bulk-mail/availability')) return getBulkAvailability();
    if (url.endsWith('/api/auth/me')) {
      return jsonResponse({ user: { user_id: 'user-1', tenant_code: '10CA000001', email: 'operator@example.local', role } });
    }
    if (url.endsWith('/api/auth/refresh')) {
      if (typeof history !== 'function' && !(history instanceof TypeError) && 'status' in history) {
        return jsonResponse({ code: 'UNAUTHORIZED' }, 401);
      }
      return jsonResponse({ expires_in: 900, user: {} });
    }
    if (url.endsWith('/api/license/check')) {
      return getLicense();
    }
    if (url.endsWith('/api/locations')) {
      return jsonResponse(locationIds.map((id, index) => ({
          location_id: id,
          location_code: 'OFFICE-A',
          location_name: `Office ${index + 1}`,
          type: 'office',
          is_active: true,
        })));
    }
    if (url.includes('/people')) {
      return jsonResponse([]);
    }
    if (url.includes('/api/scan-events?')) {
      const result = typeof history === 'function' ? history(new URL(url)) : history;
      if (result instanceof TypeError) {
        throw result;
      }
      if ('status' in result) {
        return jsonResponse({ code: 'UNAUTHORIZED', message: '登录已失效' }, result.status);
      }
      return jsonResponse(result);
    }
    if (url.includes('/api/scan-events/') && url.endsWith('/cancel')) {
      if (cancelError) throw cancelError;
      return jsonResponse({
        scan_event_id: '55555555-5555-4555-8555-555555555555',
        mail_job_id: '66666666-6666-4666-8666-666666666666',
        effective_status: 'canceled',
        mail_status: 'canceled',
        canceled_at: '2026-07-20T01:02:05.000Z',
        server_time: '2026-07-20T01:02:05.000Z',
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  });
}

function namedHistoryItem(index: number): ScanHistoryItem {
  const item = historyItem('sent');
  return { ...item, scan_event_id: `scan-${index}`, person_name: `Person ${index}` };
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function licenseResponse(status: string, canSend: boolean) {
  return jsonResponse({
    status,
    plan: subscriptionPlan,
    end_at: '2026-12-31T00:00:00.000Z',
    expired_at: '2026-12-31T00:00:00.000Z',
    grace_period: null,
    can_send: canSend,
  });
}

function historyItem(status: ScanHistoryItem['status'], errorMessage = status === 'failed' ? '邮件发送失败' : null): ScanHistoryItem {
  return {
    scan_event_id: '55555555-5555-4555-8555-555555555555',
    location_id: locationId,
    location_name: 'Office A',
    person_code: '01K0ABC80001',
    person_name: 'History Person',
    scan_code: '01K0ABC80001',
    scan_type: 'entry',
    same_action_warning: null,
    action: 'entry',
    effective_action: status === 'canceled' ? null : 'entry',
    action_source: 'person_action_code',
    received_at: '2026-07-20T01:02:03.000Z',
    status,
    effective_status: status === 'canceled' ? 'canceled' : 'active',
    mail_status: status,
    can_cancel: status === 'waiting',
    cancel_until: status === 'waiting' ? '2026-07-20T01:02:13.000Z' : null,
    server_time: '2026-07-20T01:02:04.000Z',
    canceled_at: status === 'canceled' ? '2026-07-20T01:02:05.000Z' : null,
    mail_job: {
      mail_job_id: '66666666-6666-4666-8666-666666666666',
      status,
      action: 'entry',
      sent_at: status === 'sent' ? '2026-07-20T01:03:03.000Z' : null,
      error_message: errorMessage,
    },
  };
}
