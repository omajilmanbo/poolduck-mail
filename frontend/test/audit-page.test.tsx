import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import AuditPage from '../app/audit/page';
import type { AuditLogItem, ManagedOperator, MeResponse } from '../src/api/client';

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
    resource_type: 'fixture',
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
    .mockResolvedValueOnce(auditPage('initial', 'old-cursor'))
    .mockReturnValueOnce(olderPage)
    .mockResolvedValueOnce(auditPage('latest', null));
  mockAuditFetch(logs);

  render(<AuditPage />);
  await screen.findByText('fixture/initial');
  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  await screen.findByText('正在加载操作记录…');
  fireEvent.change(screen.getByLabelText('操作类型'), { target: { value: 'auth.login' } });
  fireEvent.click(screen.getByRole('button', { name: '查询' }));
  await screen.findByText('fixture/latest');

  await act(async () => finishOlderPage(auditPage('late', 'stale-cursor')));

  expect(screen.queryByText('fixture/late')).toBeNull();
  expect(screen.getByRole('status').textContent).toBe('第 1 页 · 1 条记录');
  expect(screen.getByRole<HTMLButtonElement>('button', { name: '下一页' }).disabled).toBe(true);
  expect(logs.mock.calls[2][0].searchParams.has('cursor')).toBe(false);
});

it('keeps the last successful page and cursor available when navigation fails', async () => {
  const logs = vi.fn()
    .mockResolvedValueOnce(auditPage('first', 'next-cursor'))
    .mockResolvedValueOnce(json({}, 503))
    .mockResolvedValueOnce(auditPage('second', null));
  mockAuditFetch(logs);

  render(<AuditPage />);
  await screen.findByText('fixture/first');
  const next = screen.getByRole<HTMLButtonElement>('button', { name: '下一页' });
  fireEvent.click(next);
  await screen.findByRole('alert');
  expect(screen.getByRole('status').textContent).toBe('第 1 页 · 1 条记录');
  expect(screen.queryByText('fixture/first')).toBeTruthy();

  fireEvent.click(next);
  await screen.findByText('fixture/second');
  expect(screen.getByRole('status').textContent).toBe('第 2 页 · 1 条记录');
  expect(screen.queryByRole('alert')).toBeNull();
  await waitFor(() => expect(next.disabled).toBe(true));
  expect(logs.mock.calls[2][0].search).toBe(logs.mock.calls[1][0].search);
});

it('keeps history and the current account usable when the operator list is unavailable', async () => {
  let finishUsers!: (response: Response) => void;
  const pendingUsers = new Promise<Response>((resolve) => { finishUsers = resolve; });
  const logs = vi.fn((url: URL) => auditPage('historical', null, {
    actor_user_id: url.searchParams.get('actor_user_id') ?? '55555555-5555-4555-8555-555555555555',
    result: 'denied',
  }));
  mockAuditFetch(logs, () => pendingUsers);

  render(<AuditPage />);
  const row = (await screen.findByText('fixture/historical')).closest('tr')!;
  expect(within(row).getByText('未知操作（fixture.inspect）')).toBeTruthy();
  expect(within(row).getByText('无法识别的账号')).toBeTruthy();
  expect(within(row).getByText('已拒绝')).toBeTruthy();

  fireEvent.click(screen.getByText('更多筛选'));
  await act(async () => finishUsers(json({}, 503)));
  await screen.findByText('暂时无法加载操作员账号，仍可查看全部记录或按自己筛选。');
  const actors = screen.getByLabelText('操作者');
  expect(within(actors).getAllByRole('option').map((option) => option.textContent))
    .toEqual(['全部操作者', '我（管理员）']);
  fireEvent.change(actors, { target: { value: manager.user_id } });
  fireEvent.click(screen.getByRole('button', { name: '查询' }));
  await within(row).findByText('我（管理员）');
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
    () => auditPage('older-login', null, { actor_user_id: operator.user_id, action: 'auth.login' }),
    () => json([operator]),
  );

  render(<AuditPage />);
  const row = (await screen.findByText('fixture/older-login')).closest('tr')!;
  await within(row).findByText('old-operator（已停用）');
  fireEvent.click(screen.getByText('更多筛选'));
  expect(within(screen.getByLabelText('操作者')).getByRole('option', { name: 'old-operator（已停用）' })).toBeTruthy();
  expect(screen.queryByText(operator.email!)).toBeNull();
});

it('uses the selected operation label for related codes matched by the API', async () => {
  const logs = vi.fn((url: URL) => {
    const action = 'mail.send.failed';
    const filter = url.searchParams.get('action');
    return !filter || action.includes(filter)
      ? auditPage('failed-mail', null, { action, result: 'failure' })
      : json({ items: [], next_cursor: null });
  });
  mockAuditFetch(logs);

  render(<AuditPage />);
  await screen.findByText('fixture/failed-mail');
  const operations = screen.getByLabelText('操作类型');
  const sendMail = within(operations).getByRole<HTMLOptionElement>('option', { name: /^发送邮件$/ });
  fireEvent.change(operations, { target: { value: sendMail.value } });
  fireEvent.click(screen.getByRole('button', { name: '查询' }));

  const row = (await screen.findByText('fixture/failed-mail')).closest('tr')!;
  expect(within(row).getByText('发送邮件')).toBeTruthy();
  expect(within(row).getByText('失败')).toBeTruthy();
  expect(logs.mock.calls.at(-1)?.[0].searchParams.get('action')).toBe('mail.send');
});

it('reports a rejected export without retrying with wider filters', async () => {
  const logs = vi.fn()
    .mockResolvedValueOnce(auditPage('first', 'next-cursor'))
    .mockResolvedValueOnce(auditPage('second', null));
  const exportLogs = vi.fn<(url: URL) => Response>(() => json({}, 400));
  mockAuditFetch(logs, () => json([]), exportLogs);
  render(<AuditPage />);
  await screen.findByText('fixture/first');
  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  await screen.findByText('fixture/second');

  const start = '2026-11-17T09:00';
  const end = '2026-11-17T11:00';
  fireEvent.change(screen.getByLabelText('开始时间'), { target: { value: start } });
  fireEvent.change(screen.getByLabelText('结束时间'), { target: { value: end } });
  fireEvent.change(screen.getByLabelText('操作类型'), { target: { value: 'auth.login' } });
  fireEvent.change(screen.getByLabelText('结果', { exact: true }), { target: { value: 'failure' } });
  fireEvent.click(screen.getByText('更多筛选'));
  const actors = screen.getByLabelText<HTMLSelectElement>('操作者');
  fireEvent.change(actors, { target: { value: manager.user_id } });
  fireEvent.click(screen.getByRole('button', { name: '导出 CSV' }));

  expect((await screen.findByRole('alert')).textContent).toBe('操作记录导出失败，请检查筛选条件后重试。');
  expect(exportLogs).toHaveBeenCalledTimes(1);
  expect(Object.fromEntries(exportLogs.mock.calls[0][0].searchParams)).toEqual({
    created_from: new Date(start).toISOString(),
    created_to: new Date(end).toISOString(),
    action: 'auth.login',
    result: 'failure',
    actor_user_id: manager.user_id,
  });
  expect(actors.value).toBe(manager.user_id);
  expect(screen.getByRole('status').textContent).toBe('第 2 页 · 1 条记录');
});

it('does not export when a required date is missing', async () => {
  const exportLogs = vi.fn(() => json({}, 400));
  mockAuditFetch(() => auditPage('first', null), () => json([]), exportLogs);
  render(<AuditPage />);
  await screen.findByText('fixture/first');
  fireEvent.change(screen.getByLabelText('开始时间'), { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: '导出 CSV' }));

  expect((await screen.findByRole('alert')).textContent).toBe('操作记录导出失败，请检查筛选条件后重试。');
  expect(exportLogs).not.toHaveBeenCalled();
});
