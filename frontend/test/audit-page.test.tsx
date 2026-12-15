import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { auditSummary } from '../app/audit/labels';
import AuditPage from '../app/audit/page';
import type { AuditLogItem, ManagedOperator, MeResponse } from '../src/api/client';

it('distinguishes subscription states from account states', () => {
  expect(auditSummary({ status: 'trial' }, 'subscription')).toBe('トライアル中');
  expect(auditSummary({ status: 'active' }, 'subscription')).toBe('契約中');
  expect(auditSummary({ status: 'suspended' }, 'subscription')).toBe('利用停止中');
  expect(auditSummary({ status: 'active' }, 'user')).toBe('有効');
  expect(auditSummary({ status: 'other' }, 'subscription')).toBe('不明');
});

const manager: MeResponse['user'] = {
  user_id: '33333333-3333-4333-8333-333333333333',
  tenant_code: '10CA000001',
  username: null,
  email: 'synthetic-manager@example.local',
  role: 'tenant_manager',
};

function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

function auditPage(resource: string, next_cursor: string | null, fields: Partial<AuditLogItem> = {}) {
  const item: AuditLogItem = {
    audit_log_id: resource,
    actor_user_id: null,
    action: 'fixture.inspect',
    resource_type: 'location',
    resource_id: resource,
    result: 'success',
    metadata: {},
    created_at: '2026-11-17T01:00:00.000Z',
    ...fields,
  };
  return json({ items: [item], next_cursor });
}

function mockAuditFetch(
  logs: (url: URL) => Response | Promise<Response>,
  users: () => Response | Promise<Response> = () => json([]),
  exportLogs: (url: URL) => Response | Promise<Response> = () => json({}, 400),
) {
  const fetchMock = vi.fn(async (input: string) => {
    const url = new URL(input);
    switch (url.pathname) {
      case '/api/auth/me': return json({ user: manager });
      case '/api/users': return users();
      case '/api/audit-logs': return logs(url);
      case '/api/audit-logs/export': return exportLogs(url);
      default: throw new Error(`Unexpected request to ${url.pathname}`);
    }
  });
  vi.stubGlobal('fetch', fetchMock);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('ignores a late page response after a new query has succeeded', async () => {
  let finishOlderPage!: (response: Response) => void;
  const olderPage = new Promise<Response>((resolve) => { finishOlderPage = resolve; });
  const logs = vi.fn()
    .mockResolvedValueOnce(auditPage('A0000001', 'old-cursor'))
    .mockReturnValueOnce(olderPage)
    .mockResolvedValueOnce(auditPage('A0000002', null));
  mockAuditFetch(logs);

  render(<AuditPage />);
  await screen.findByText('拠点 A0000001');
  fireEvent.click(screen.getByRole('button', { name: '次のページ' }));
  await screen.findByText('操作履歴を読み込んでいます…');
  fireEvent.change(screen.getByLabelText('操作の種類'), { target: { value: 'auth.login' } });
  fireEvent.click(screen.getByRole('button', { name: '検索' }));
  await screen.findByText('拠点 A0000002');

  await act(async () => finishOlderPage(auditPage('A0000003', 'stale-cursor')));

  expect(screen.queryByText('拠点 A0000003')).toBeNull();
  expect(screen.getByRole('status').textContent).toBe('1ページ目・1件');
  expect(screen.getByRole<HTMLButtonElement>('button', { name: '次のページ' }).disabled).toBe(true);
  expect(logs.mock.calls[2][0].searchParams.has('cursor')).toBe(false);
});

it('keeps the last successful page and cursor available when navigation fails', async () => {
  const logs = vi.fn()
    .mockResolvedValueOnce(auditPage('A0000004', 'next-cursor'))
    .mockResolvedValueOnce(json({}, 503))
    .mockResolvedValueOnce(auditPage('A0000005', null));
  mockAuditFetch(logs);

  render(<AuditPage />);
  await screen.findByText('拠点 A0000004');
  const next = screen.getByRole<HTMLButtonElement>('button', { name: '次のページ' });
  fireEvent.click(next);
  await screen.findByRole('alert');
  expect(screen.getByRole('status').textContent).toBe('1ページ目・1件');
  expect(screen.queryByText('拠点 A0000004')).toBeTruthy();

  fireEvent.click(next);
  await screen.findByText('拠点 A0000005');
  expect(screen.getByRole('status').textContent).toBe('2ページ目・1件');
  expect(screen.queryByRole('alert')).toBeNull();
  await waitFor(() => expect(next.disabled).toBe(true));
  expect(logs.mock.calls[2][0].search).toBe(logs.mock.calls[1][0].search);
});

it('keeps history and the current account usable when the operator list is unavailable', async () => {
  let finishUsers!: (response: Response) => void;
  const pendingUsers = new Promise<Response>((resolve) => { finishUsers = resolve; });
  const logs = vi.fn((url: URL) => auditPage('A0000006', null, {
    actor_user_id: url.searchParams.get('actor_user_id') ?? '55555555-5555-4555-8555-555555555555',
    result: 'denied',
  }));
  mockAuditFetch(logs, () => pendingUsers);

  render(<AuditPage />);
  const row = (await screen.findByText('拠点 A0000006')).closest('tr')!;
  expect(within(row).getByText('不明な操作')).toBeTruthy();
  expect(within(row).getByText('不明なユーザー')).toBeTruthy();
  expect(within(row).getByText('拒否')).toBeTruthy();

  fireEvent.click(screen.getByText('詳細条件'));
  await act(async () => finishUsers(json({}, 503)));
  await screen.findByText('オペレーターを読み込めませんでした。すべての操作履歴の表示と、ご自身の履歴の絞り込みは可能です。');
  const actors = screen.getByLabelText('操作者');
  expect(within(actors).getAllByRole('option').map((option) => option.textContent))
    .toEqual(['すべての操作者', '自分（管理者）']);
  fireEvent.change(actors, { target: { value: manager.user_id } });
  fireEvent.click(screen.getByRole('button', { name: '検索' }));
  await within(row).findByText('自分（管理者）');
  expect(logs.mock.calls.at(-1)?.[0].searchParams.get('actor_user_id')).toBe(manager.user_id);
});

it('shows a known disabled operator by username in the history and filter', async () => {
  const operator: ManagedOperator = {
    user_id: '44444444-4444-4444-8444-444444444444',
    username: 'old-operator',
    email: 'synthetic-operator@example.local',
    role: 'operator',
    status: 'inactive',
    last_login_at: null,
    created_at: '2026-11-15T00:00:00.000Z',
    updated_at: '2026-11-16T00:00:00.000Z',
  };
  mockAuditFetch(
    () => auditPage('A0000007', null, { actor_user_id: operator.user_id, action: 'auth.login' }),
    () => json([operator]),
  );

  render(<AuditPage />);
  const row = (await screen.findByText('拠点 A0000007')).closest('tr')!;
  await within(row).findByText('old-operator（無効）');
  fireEvent.click(screen.getByText('詳細条件'));
  expect(within(screen.getByLabelText('操作者')).getByRole('option', { name: 'old-operator（無効）' })).toBeTruthy();
  expect(screen.queryByText(operator.email!)).toBeNull();
});

it('uses the selected operation label for related codes matched by the API', async () => {
  const logs = vi.fn((url: URL) => {
    const action = 'mail.send.failed';
    const filter = url.searchParams.get('action');
    return !filter || action.includes(filter)
      ? auditPage('A0000008', null, { action, result: 'failure' })
      : json({ items: [], next_cursor: null });
  });
  mockAuditFetch(logs);

  render(<AuditPage />);
  await screen.findByText('拠点 A0000008');
  const operations = screen.getByLabelText('操作の種類');
  const sendMail = within(operations).getByRole<HTMLOptionElement>('option', { name: /^メール送信$/ });
  fireEvent.change(operations, { target: { value: sendMail.value } });
  fireEvent.click(screen.getByRole('button', { name: '検索' }));

  const row = (await screen.findByText('拠点 A0000008')).closest('tr')!;
  expect(within(row).getByText('メール送信')).toBeTruthy();
  expect(within(row).getByText('失敗')).toBeTruthy();
  expect(logs.mock.calls.at(-1)?.[0].searchParams.get('action')).toBe('mail.send');
});

it('reports a rejected export without retrying with wider filters', async () => {
  const logs = vi.fn()
    .mockResolvedValueOnce(auditPage('A0000004', 'next-cursor'))
    .mockResolvedValueOnce(auditPage('A0000005', null));
  const exportLogs = vi.fn<(url: URL) => Response>(() => json({}, 400));
  mockAuditFetch(logs, () => json([]), exportLogs);
  render(<AuditPage />);
  await screen.findByText('拠点 A0000004');
  fireEvent.click(screen.getByRole('button', { name: '次のページ' }));
  await screen.findByText('拠点 A0000005');

  const start = '2026-11-17T09:00';
  const end = '2026-11-17T11:00';
  fireEvent.change(screen.getByLabelText('開始日時'), { target: { value: start } });
  fireEvent.change(screen.getByLabelText('終了日時'), { target: { value: end } });
  fireEvent.change(screen.getByLabelText('操作の種類'), { target: { value: 'auth.login' } });
  fireEvent.change(screen.getByLabelText('結果', { exact: true }), { target: { value: 'failure' } });
  fireEvent.click(screen.getByText('詳細条件'));
  const actors = screen.getByLabelText<HTMLSelectElement>('操作者');
  fireEvent.change(actors, { target: { value: manager.user_id } });
  fireEvent.click(screen.getByRole('button', { name: 'CSV出力' }));

  expect((await screen.findByRole('alert')).textContent).toBe('操作履歴を出力できませんでした。検索条件を確認し、もう一度お試しください。');
  expect(exportLogs).toHaveBeenCalledTimes(1);
  expect(Object.fromEntries(exportLogs.mock.calls[0][0].searchParams)).toEqual({
    created_from: new Date(start).toISOString(),
    created_to: new Date(end).toISOString(),
    action: 'auth.login',
    result: 'failure',
    actor_user_id: manager.user_id,
  });
  expect(actors.value).toBe(manager.user_id);
  expect(screen.getByRole('status').textContent).toBe('2ページ目・1件');
});

it('does not export when a required date is missing', async () => {
  const exportLogs = vi.fn(() => json({}, 400));
  mockAuditFetch(() => auditPage('A0000004', null), () => json([]), exportLogs);
  render(<AuditPage />);
  await screen.findByText('拠点 A0000004');
  fireEvent.change(screen.getByLabelText('開始日時'), { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: 'CSV出力' }));

  expect((await screen.findByRole('alert')).textContent).toBe('操作履歴を出力できませんでした。検索条件を確認し、もう一度お試しください。');
  expect(exportLogs).not.toHaveBeenCalled();
});

it('shows public codes and translated details without exposing raw fields or unrecognized values', async () => {
  mockAuditFetch(() => auditPage('A00000000001', null, {
    action: 'scan.created', resource_type: 'person_mapping', result: 'future_result',
    metadata: { location_id: 'A0000001', action: 'entry', role: 'operator', reason: 'NEW_REASON',
      mail_job_id: 'internal-id', detail: { email: 'secret@example.invalid' }, status: 'new_status' },
  }));
  render(<AuditPage />);
  const row = (await screen.findByText('利用者 A00000000001')).closest('tr')!;
  expect(within(row).getByText('スキャンの登録')).toBeTruthy();
  expect(within(row).getByText('結果不明')).toBeTruthy();
  expect(row.textContent).toContain('拠点 A0000001・入室・オペレーター');
  expect(document.body.textContent).not.toMatch(/scan\.created|person_mapping|future_result|location_id|operator|NEW_REASON|internal-id|@|new_status/);
});

it('filters bulk confirmations by code but renders only the counts and a Japanese label', async () => {
  const logs = vi.fn<(url: URL) => Response>(() => auditPage('private-batch', null, {
    action: 'bulk_mail.confirm', resource_type: 'bulk_mail_batch',
    metadata: { people: 3, addresses: 2, body: 'private-text', count: 'untrusted' },
  }));
  mockAuditFetch(logs);
  render(<AuditPage />);
  await screen.findByText('利用者数 3・宛先数 2');
  const actions = screen.getByLabelText('操作の種類');
  const confirm = within(actions).getByRole<HTMLOptionElement>('option', { name: '一斉メールの送信依頼' });
  fireEvent.change(actions, { target: { value: confirm.value } });
  fireEvent.click(screen.getByRole('button', { name: '検索' }));
  await waitFor(() => expect(logs.mock.calls.at(-1)?.[0].searchParams.get('action')).toBe('bulk_mail.confirm'));
  expect(document.body.textContent).not.toMatch(/bulk_mail|private-batch|private-text|untrusted/);
});

it('does not fetch history or user choices for an operator', async () => {
  const fetch = vi.fn(async () => json({ user: { ...manager, role: 'operator' } }));
  vi.stubGlobal('fetch', fetch);
  vi.stubGlobal('window', Object.create(window, { location: { value: { href: '/audit' } } }));
  render(<AuditPage />);
  await waitFor(() => expect(window.location.href).toBe('/'));
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('table')).toBeNull();
});
