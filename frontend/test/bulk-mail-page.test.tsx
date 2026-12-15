import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import BulkMailPage from '../app/bulk-mail/page';

const locations = [
  { id: 'pine', name: '松馆', people: [{ id: 'a', name: '甲一', eligibility: 'eligible', selection_key: 'row-a' },
    { id: 'b', name: '甲二', eligibility: 'eligible', selection_key: 'row-b' }] },
  { id: 'bamboo', name: '竹馆', people: [{ id: 'c', name: '竹一', eligibility: 'eligible', selection_key: 'row-c' }] },
];
const records = [
  { id: 'later', created_at: '2026-11-30T16:00:00Z', can_stop: false },
  { id: 'earlier', created_at: '2026-11-30T15:00:00Z', can_stop: false },
];
const subject = '虚构接待通知';
const body = '第一段\n\n<请在两点抵达>';

function json(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
}

function server(routes: Record<string, (options?: RequestInit) => Response | Promise<Response>> = {}) {
  const defaults: typeof routes = {
    '/api/auth/me': () => json({ user: { user_id: 'operator', tenant_code: 'tenant-a', role: 'operator' } }),
    '/api/license/check': () => json({ status: 'active', can_send: true }),
    '/api/bulk-mail/availability': () => json({ available: true }),
    '/api/bulk-mail/recipients': () => json({ locations }),
    '/api/bulk-mail/records': () => json({ records: [], next_cursor: null }),
  };
  const fetch = vi.fn((input: string, options?: RequestInit) => {
    const url = new URL(input);
    const handler = routes[url.pathname + url.search] ?? defaults[url.pathname];
    if (!handler) throw new Error('Unexpected route ' + url.pathname);
    return handler(options);
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

beforeEach(() => {
  // jsdom exposes HTMLDialogElement but does not implement its modal methods.
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function selectAllAndWrite() {
  fireEvent.click(screen.getByRole('checkbox', { name: '松馆の送信対象者を全員選択' }));
  fireEvent.click(screen.getByRole('checkbox', { name: '竹馆の送信対象者を全員選択' }));
  fireEvent.change(screen.getByLabelText('件名'), { target: { value: subject } });
  fireEvent.change(screen.getByLabelText('本文'), { target: { value: body } });
}

const previewData = { preview_id: 'preview-one', locations: [
  { id: 'pine', name: '松馆', count: 2 }, { id: 'bamboo', name: '竹馆', count: 1 },
], person_count: 3, address_count: 2, selection_keys: ['row-a', 'row-b', 'row-c'], subject, body };

function previewResponse() {
  return json(previewData);
}

it('submits only the signed preview token from the original confirmation dialog', async () => {
  const confirm = vi.fn<(options?: RequestInit) => Response>(() => json({ id: 'sent' }));
  server({
    '/api/bulk-mail/preview': previewResponse,
    '/api/bulk-mail/confirm': confirm,
  });
  render(<BulkMailPage />);
  await screen.findByRole('checkbox', { name: '松馆の送信対象者を全員選択' });
  selectAllAndWrite();
  fireEvent.click(screen.getByRole('button', { name: '送信内容を確認' }));
  const dialog = within(await screen.findByRole('dialog'));
  expect(dialog.queryByText(/本番送信|模擬送信|mock|oci_email_delivery_https/)).toBeNull();
  expect(screen.getByRole('dialog').textContent).toContain(body);
  const submit = dialog.getByRole<HTMLButtonElement>('button', { name: '一斉送信する' });
  expect(submit.disabled).toBe(false);
  expect(confirm).not.toHaveBeenCalled();
  fireEvent.click(submit);
  await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
  expect(JSON.parse(String(confirm.mock.calls[0][0]?.body)))
    .toEqual({ preview_id: 'preview-one' });
});

it('starts empty on each visit, expands without selecting, and fixes selection to individual people', async () => {
  let tree = locations;
  server({ '/api/bulk-mail/recipients': () => json({ locations: tree }) });
  const page = render(<BulkMailPage />);
  const parent = await screen.findByRole<HTMLInputElement>('checkbox', { name: '松馆の送信対象者を全員選択' });
  const preview = screen.getByRole<HTMLButtonElement>('button', { name: '送信内容を確認' });
  expect(parent.checked).toBe(false);
  expect(preview.disabled).toBe(true);
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: '件名' }).value).toBe('');
  fireEvent.click(screen.getByRole('button', { name: '松馆' }));
  const child = screen.getByRole<HTMLInputElement>('checkbox', { name: '甲一' });
  expect(child.checked).toBe(false);
  fireEvent.click(parent);
  expect(child.checked).toBe(true);
  fireEvent.click(child);
  expect(parent.indeterminate).toBe(true);
  fireEvent.click(child);
  tree = [{ ...locations[0], people: [...locations[0].people,
    { id: 'd', name: '新人员', eligibility: 'eligible', selection_key: 'row-d' }] }, locations[1]];
  fireEvent.focus(window);
  await waitFor(() => expect(screen.getByRole<HTMLInputElement>('checkbox', { name: '松馆の送信対象者を全員選択' }).indeterminate).toBe(true));
  page.unmount();
  render(<BulkMailPage />);
  expect((await screen.findByRole<HTMLInputElement>('checkbox', { name: '松馆の送信対象者を全員選択' })).checked).toBe(false);
});

it('selects only eligible people in a mixed location and explains disabled rows', async () => {
  const preview = vi.fn<(options?: RequestInit) => Response>(() => json({ ...previewData, person_count: 2,
    locations: [previewData.locations[0]], selection_keys: ['row-a', 'row-b'] }));
  server({
    '/api/bulk-mail/recipients': () => json({ locations: [
      { ...locations[0], people: [...locations[0].people, { id: 'x', name: '甲三', eligibility: 'invalid_address' }] },
      { ...locations[1], people: [{ ...locations[1].people[0], eligibility: 'opted_out' }] },
    ] }),
    '/api/bulk-mail/preview': preview,
  });
  render(<BulkMailPage />);
  const parent = await screen.findByRole<HTMLInputElement>('checkbox', { name: '松馆の送信対象者を全員選択' });
  fireEvent.click(screen.getByRole('button', { name: '松馆' }));
  expect(screen.getByRole<HTMLInputElement>('checkbox', { name: /甲三/ }).disabled).toBe(true);
  expect(screen.getByText(/メールアドレスが無効です/)).toBeTruthy();
  expect(screen.getByRole<HTMLInputElement>('checkbox', { name: '竹馆の送信対象者を全員選択' }).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '竹馆' }));
  expect(screen.getByText(/配信停止済み/)).toBeTruthy();
  fireEvent.click(screen.getByRole('checkbox', { name: '甲一' }));
  expect(parent.indeterminate).toBe(true);
  fireEvent.click(parent);
  expect(parent.checked).toBe(true);
  expect(screen.getByText('2人中2人を選択')).toBeTruthy();
  expect(screen.getByRole<HTMLInputElement>('checkbox', { name: /甲三/ }).checked).toBe(false);
  fireEvent.change(screen.getByLabelText('件名'), { target: { value: subject } });
  fireEvent.change(screen.getByLabelText('本文'), { target: { value: body } });
  fireEvent.click(screen.getByRole('button', { name: '送信内容を確認' }));
  await screen.findByRole('dialog');
  expect(JSON.parse(String(preview.mock.calls[0][0]?.body)).person_ids).toEqual(['a', 'b']);
});

it('discards a first preview after a change to another valid address without modifying the draft or submitting', async () => {
  const changedKeys = ['row-a', 'row-b', 'updated-c'];
  let updated = false;
  const fetch = server({
    '/api/bulk-mail/preview': () => {
      updated = true;
      return json({ ...previewData, selection_keys: changedKeys });
    },
    '/api/bulk-mail/recipients': () => json({ locations: updated ? [locations[0], { ...locations[1],
      people: [{ ...locations[1].people[0], selection_key: 'updated-c' }] }] : locations }),
  });
  render(<BulkMailPage />);
  await screen.findByLabelText('件名');
  selectAllAndWrite();
  fireEvent.click(screen.getByRole('button', { name: '送信内容を確認' }));
  await screen.findByText(/もう一度「送信内容を確認」/);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByRole<HTMLInputElement>('checkbox', { name: '竹馆の送信対象者を全員選択' }).checked).toBe(false);
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: '本文' }).value).toBe(body);
  expect(fetch.mock.calls.some(([url]) => url.endsWith('/confirm'))).toBe(false);
});

it('distinguishes a loaded list without eligible recipients from a list that failed to load', async () => {
  let offline = true;
  server({ '/api/bulk-mail/recipients': () => offline ? json({}, 503) : json({ locations: [
    { ...locations[0], people: [{ id: 'x', name: '甲三', eligibility: 'opted_out' }] },
  ] }) });
  render(<BulkMailPage />);
  await screen.findByText(/読み込めませんでした/);
  offline = false;
  fireEvent.click(screen.getByRole('button', { name: '再試行' }));
  await screen.findByText(/選択できる宛先はありません/);
  expect(screen.queryByText(/読み込めませんでした/)).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>('button', { name: '送信内容を確認' }).disabled).toBe(true);
});

it.each(['preview', 'confirm'])('refreshes the whole selection and keeps the draft after an opt-out at %s', async stage => {
  let lost = false;
  function changed() {
    lost = true;
    return json({ code: 'BULK_SELECTION_CHANGED' }, 409);
  }
  const fetch = server({
    '/api/bulk-mail/recipients': () => json({ locations: lost ? [
      locations[0], { ...locations[1], people: [{ ...locations[1].people[0], eligibility: 'opted_out' }] },
    ] : locations }),
    '/api/bulk-mail/preview': stage === 'preview' ? changed : previewResponse,
    '/api/bulk-mail/confirm': changed,
  });
  render(<BulkMailPage />);
  await screen.findByLabelText('件名');
  selectAllAndWrite();
  fireEvent.click(screen.getByRole('button', { name: '送信内容を確認' }));
  if (stage === 'confirm') fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '一斉送信する' }));
  await screen.findByText(/もう一度「送信内容を確認」/);
  expect(screen.queryByRole('dialog')).toBeNull();
  const blocked = screen.getByRole<HTMLInputElement>('checkbox', { name: '竹馆の送信対象者を全員選択' });
  expect(blocked.disabled).toBe(true);
  expect(blocked.checked).toBe(false);
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: '件名' }).value).toBe(subject);
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: '本文' }).value).toBe(body);
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('/preview'))).toHaveLength(1);
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('/confirm'))).toHaveLength(stage === 'preview' ? 0 : 1);
});

it('uses a server preview, preserves the draft when returning and retries a lost confirmation using its original ID', async () => {
  const preview = vi.fn<(options?: RequestInit) => Response>(previewResponse);
  const confirm = vi.fn().mockRejectedValueOnce(new TypeError('offline')).mockResolvedValueOnce(json({ id: 'later' }));
  server({ '/api/bulk-mail/preview': preview, '/api/bulk-mail/confirm': confirm });
  render(<BulkMailPage />);
  await screen.findByLabelText('件名');
  selectAllAndWrite();
  const proceed = screen.getByRole('button', { name: '送信内容を確認' });
  fireEvent.change(screen.getByLabelText('本文'), { target: { value: '  ' } });
  expect((proceed as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('本文'), { target: { value: body } });
  fireEvent.click(proceed);
  let dialog = await screen.findByRole('dialog');
  expect(dialog.textContent).toContain('2拠点');
  expect(dialog.textContent).toContain('3人');
  expect(dialog.textContent).toContain('2件のメールアドレス');
  expect(dialog.textContent).toContain(body);
  expect(confirm).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole('button', { name: '編集に戻る' }));
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: '本文' }).value).toBe(body);
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(proceed);
  dialog = await screen.findByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button', { name: '一斉送信する' }));
  expect((await within(dialog).findByRole('alert')).textContent).toContain('送信依頼の結果を確認できませんでした');
  fireEvent.click(within(dialog).getByRole('button', { name: '一斉送信する' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(preview).toHaveBeenCalledTimes(2);
  expect(JSON.parse(String(preview.mock.calls[0][0]?.body)))
    .toEqual({ person_ids: ['a', 'b', 'c'], subject, body });
  expect(confirm.mock.calls.map(([request]) => JSON.parse(request.body)))
    .toEqual([
      { preview_id: 'preview-one' },
      { preview_id: 'preview-one' },
    ]);
});

it('shows each batch separately on its Japan date; opening details is independent, lazy and reauthorized', async () => {
  let revoked = false;
  let releaseRecipients!: (value: Response) => void;
  const recipients = vi.fn().mockImplementationOnce(() => json({ locations: [{
    id: 'pine', name: '当时的馆名', people: [{ id: 'a', name: '当时的人员', email_masked: 'a***@example.invalid', shared: true }],
  }] })).mockImplementationOnce(() => new Promise<Response>((resolve) => { releaseRecipients = resolve; }));
  const content = vi.fn(() => revoked ? json({}, 404) : json({ subject, body }));
  server({
    '/api/bulk-mail/records': () => json({ records: revoked ? [] : records, next_cursor: null }),
    '/api/bulk-mail/recipients': () => json({ locations: revoked ? [] : locations }),
    '/api/bulk-mail/records/later/recipients': recipients,
    '/api/bulk-mail/records/later/content': content,
  });
  render(<BulkMailPage />);
  const table = await screen.findByRole('table', { name: '送信履歴' });
  const rows = await within(table).findAllByText('2026年12月1日');
  expect(rows).toHaveLength(2);
  const row = rows[0].closest('tr')!;
  expect(within(row).getAllByRole('cell')).toHaveLength(3);
  expect(screen.queryByText(/本番送信|模擬送信|送信モード|mock|oci_email_delivery_https/)).toBeNull();
  expect(recipients).not.toHaveBeenCalled();
  expect(content).not.toHaveBeenCalled();
  const showPeople = within(row).getByRole('button', { name: '宛先' });
  const showText = within(row).getByRole('button', { name: 'メール内容' });
  fireEvent.click(showPeople);
  expect(await screen.findByText('a***@example.invalid')).toBeTruthy();
  expect(row.textContent).toMatch(/共有アドレス.*1通/);
  fireEvent.click(showText);
  expect(await screen.findByText(subject)).toBeTruthy();
  fireEvent.click(showPeople);
  expect(screen.queryByText('当时的人员')).toBeNull();
  expect(screen.getByText(subject)).toBeTruthy();
  fireEvent.click(showPeople);
  fireEvent.click(showText);
  revoked = true;
  fireEvent.click(showText);
  await waitFor(() => expect(screen.queryAllByText('2026年12月1日')).toHaveLength(0));
  await act(async () => releaseRecipients(json({ locations: [{ id: 'revoked', name: '已撤权馆', people: [] }] })));
  expect(screen.queryByText('已撤权馆')).toBeNull();
  expect(screen.queryByText(subject)).toBeNull();
  expect(screen.queryByRole('button', { name: '松馆' })).toBeNull();
});

it('drops the stale scope and preview when confirmation reports a revoked location', async () => {
  let allowed = true;
  server({
    '/api/bulk-mail/recipients': () => json({ locations: allowed ? locations : [locations[0]] }),
    '/api/bulk-mail/preview': previewResponse,
    '/api/bulk-mail/confirm': () => { allowed = false; return json({}, 403); },
  });
  render(<BulkMailPage />);
  await screen.findByLabelText('件名');
  selectAllAndWrite();
  fireEvent.click(screen.getByRole('button', { name: '送信内容を確認' }));
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '一斉送信する' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await screen.findByRole('button', { name: '松馆' });
  expect(screen.queryByText('竹馆')).toBeNull();
  expect(screen.queryByText('竹一')).toBeNull();
});

it('stops the just-submitted batch outside the history table and retries the same target after a network error', async () => {
  let submitted = false;
  let stopped = false;
  const stop = vi.fn().mockRejectedValueOnce(new Error('network unavailable')).mockImplementationOnce(() => {
    stopped = true;
    return json({ id: 'later' });
  });
  server({
    '/api/bulk-mail/records': () => json({ records: submitted ? [{ ...records[0], can_stop: !stopped }] : [], next_cursor: null }),
    '/api/bulk-mail/preview': previewResponse,
    '/api/bulk-mail/confirm': () => { submitted = true; return json({ id: 'later' }); },
    '/api/bulk-mail/records/later/stop': stop,
  });
  render(<BulkMailPage />);
  await screen.findByLabelText('件名');
  selectAllAndWrite();
  fireEvent.click(screen.getByRole('button', { name: '送信内容を確認' }));
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '一斉送信する' }));
  const button = await screen.findByRole('button', { name: '未送信分を停止' });
  const history = screen.getByRole('table', { name: '送信履歴' });
  expect(within(history).getAllByRole('columnheader')).toHaveLength(3);
  expect(history.contains(button)).toBe(false);
  fireEvent.click(button);
  await screen.findByRole('alert');
  fireEvent.click(button);
  expect(await screen.findByText(/停止を依頼しました.*受け付け/)).toBeTruthy();
  expect(stop.mock.calls.map(([options]) => [options.method, options.body])).toEqual([['POST', undefined], ['POST', undefined]]);
  expect(screen.queryByRole('button', { name: '未送信分を停止' })).toBeNull();
});

it('can stop an earlier pending batch after re-entering the page and previewing another draft', async () => {
  let stopped = false;
  let submitCount = 0;
  const list = vi.fn(() => json({ records: [
    records[0], { ...records[1], can_stop: !stopped },
  ], next_cursor: null }));
  server({
    '/api/bulk-mail/records': list,
    '/api/bulk-mail/preview': previewResponse,
    '/api/bulk-mail/confirm': () => { submitCount++; return json({ id: 'unwanted' }); },
    '/api/bulk-mail/records/earlier/stop': () => { stopped = true; return json({ id: 'earlier' }); },
    '/api/bulk-mail/records/earlier/content': () => json({ subject: '以前の件名', body: '以前の本文' }),
  });
  const first = render(<BulkMailPage />);
  await screen.findByRole('table', { name: '送信履歴' });
  first.unmount();
  render(<BulkMailPage />);
  const history = await screen.findByRole('table', { name: '送信履歴' });
  expect(within(history).getAllByRole('button', { name: '未送信分を停止' })).toHaveLength(1);
  selectAllAndWrite();
  fireEvent.click(screen.getByRole('button', { name: '送信内容を確認' }));
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '編集に戻る' }));

  const previousListReads = list.mock.calls.length;
  fireEvent.click(within(history).getByRole('button', { name: '未送信分を停止' }));
  await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(previousListReads));
  await waitFor(() => expect(within(history).queryByRole('button', { name: '未送信分を停止' })).toBeNull());
  expect(within(history).getAllByRole('columnheader')).toHaveLength(3);
  expect(within(history).getAllByRole('row')).toHaveLength(3);
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: '本文' }).value).toBe(body);
  const earlier = within(history).getAllByRole('row')[2];
  fireEvent.click(within(earlier).getByRole('button', { name: 'メール内容' }));
  expect(await within(earlier).findByText('以前の本文')).toBeTruthy();
  expect(submitCount).toBe(0);
});

it('warns when a previously selected person disappears and discards the draft when the tenant session changes', async () => {
  let tenant = 'tenant-a';
  let allowed = locations;
  server({
    '/api/auth/me': () => json({ user: { tenant_code: tenant, user_id: 'operator', role: 'operator' } }),
    '/api/bulk-mail/recipients': () => json({ locations: allowed }),
  });
  render(<BulkMailPage />);
  await screen.findByLabelText('件名');
  selectAllAndWrite();
  allowed = [locations[0]];
  fireEvent.focus(window);
  await screen.findByRole('alert');
  expect(screen.queryByText('竹馆')).toBeNull();
  expect(screen.getByRole<HTMLInputElement>('checkbox', { name: '松馆の送信対象者を全員選択' }).checked).toBe(true);
  tenant = 'tenant-b';
  fireEvent.focus(window);
  expect((await screen.findByRole<HTMLInputElement>('textbox', { name: '件名' })).value).toBe('');
  expect(screen.getByRole<HTMLInputElement>('checkbox', { name: '松馆の送信対象者を全員選択' }).checked).toBe(false);
  expect(screen.queryByRole('alert')).toBeNull();
});

it('blocks multiline subject pastes and Unicode line separators before requesting preview', async () => {
  const fetch = server();
  render(<BulkMailPage />);
  await screen.findByLabelText('件名');
  selectAllAndWrite();
  const field = screen.getByRole<HTMLInputElement>('textbox', { name: '件名' });
  expect(fireEvent.paste(field, { clipboardData: { getData: () => '第一行\r\n第二行' } })).toBe(false);
  expect(field.value).toBe(subject);
  fireEvent.change(field, { target: { value: '第一行\u2028第二行' } });
  const proceed = screen.getByRole<HTMLButtonElement>('button', { name: '送信内容を確認' });
  expect(proceed.disabled).toBe(true);
  fireEvent.click(proceed);
  expect(fetch.mock.calls.some(([url]) => url.endsWith('/preview'))).toBe(false);
  fireEvent.change(field, { target: { value: '𠮷'.repeat(255) } });
  expect(proceed.disabled).toBe(false);
  fireEvent.change(field, { target: { value: '𠮷'.repeat(256) } });
  expect(proceed.disabled).toBe(true);
});

it('preserves the directory and history when preview is temporarily unavailable', async () => {
  const fetch = server({
    '/api/bulk-mail/preview': () => json({}, 503),
    '/api/bulk-mail/records': () => json({ records, next_cursor: null }),
  });
  render(<BulkMailPage />);
  await screen.findByLabelText('件名');
  selectAllAndWrite();
  fireEvent.click(screen.getByRole('button', { name: '送信内容を確認' }));
  await screen.findByText('送信内容を表示できませんでした。もう一度「送信内容を確認」を押してください。');
  expect(screen.getByRole('table', { name: '送信履歴' })).toBeTruthy();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(fetch.mock.calls.some(([url]) => url.endsWith('/confirm'))).toBe(false);
});

it('requests no business data for a platform account', async () => {
  const fetch = server({ '/api/auth/me': () => json({ user: { role: 'platform_admin' } }) });
  render(<BulkMailPage />);
  await screen.findByRole('alert');
  expect(fetch.mock.calls.every(([url]) => url.endsWith('/api/auth/me'))).toBe(true);
  expect(screen.queryByLabelText('本文')).toBeNull();
});

it('starts a fresh empty draft when the browser Back button restores the page', async () => {
  server();
  render(<BulkMailPage />);
  await screen.findByLabelText('件名');
  selectAllAndWrite();
  fireEvent(window, new PageTransitionEvent('pageshow', { persisted: true }));
  await waitFor(() => expect(screen.getByRole<HTMLInputElement>('textbox', { name: '件名' }).value).toBe(''));
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: '本文' }).value).toBe('');
  expect(screen.getByRole<HTMLInputElement>('checkbox', { name: '松馆の送信対象者を全員選択' }).checked).toBe(false);
});

it.each([200, 404, 503])('blocks a bookmarked page before loading private data when availability is absent (%s)', async (status) => {
  const fetch = server({ '/api/bulk-mail/availability': () => json({}, status) });
  render(<BulkMailPage />);
  await screen.findByRole('alert');
  expect(fetch.mock.calls.some(([url]) => url.endsWith('/bulk-mail/availability'))).toBe(true);
  expect(fetch.mock.calls.some(([url]) => url.endsWith('/recipients') || url.endsWith('/records'))).toBe(false);
  expect(screen.queryByLabelText('件名')).toBeNull();
});

it('keeps history readable for a suspended subscription and disables preview', async () => {
  server({
    '/api/license/check': () => json({ status: 'suspended', can_send: false }),
    '/api/bulk-mail/records': () => json({ records: records.slice(0, 1), next_cursor: null }),
  });
  render(<BulkMailPage />);
  await screen.findByText('2026年12月1日');
  selectAllAndWrite();
  expect(screen.getByRole<HTMLButtonElement>('button', { name: '送信内容を確認' }).disabled).toBe(true);
});

it.each(['preview', 'confirm'])('honors the bulk subscription denial at %s even when the general license flags are sendable', async (stage) => {
  const denied = () => json({ code: 'SUBSCRIPTION_NOT_SENDABLE', message: '订阅不允许发送。' }, 403);
  server({
    '/api/bulk-mail/records': () => json({ records: records.slice(0, 1), next_cursor: null }),
    '/api/bulk-mail/records/later/content': () => json({ subject: '過去の件名', body: '過去の本文' }),
    '/api/bulk-mail/preview': stage === 'preview' ? denied : previewResponse,
    '/api/bulk-mail/confirm': denied,
  });
  render(<BulkMailPage />);
  await screen.findByLabelText('件名');
  selectAllAndWrite();
  fireEvent.click(screen.getByRole('button', { name: '送信内容を確認' }));
  if (stage === 'confirm') fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '一斉送信する' }));
  await screen.findByText(/契約開始前または送信停止中/);
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.focus(window);
  const proceed = await screen.findByRole<HTMLButtonElement>('button', { name: '送信内容を確認' });
  expect(proceed.disabled).toBe(true);
  fireEvent.click(within(screen.getByRole('table', { name: '送信履歴' })).getByRole('button', { name: 'メール内容' }));
  expect(await screen.findByText('過去の本文')).toBeTruthy();
});

it('shows the manager’s authorized locations and history but keeps unknown eligibility unselectable', async () => {
  server({
    '/api/auth/me': () => json({ user: { user_id: 'manager', tenant_code: 'tenant-a', role: 'tenant_manager' } }),
    '/api/bulk-mail/recipients': () => json({ locations: [
      ...locations, { id: 'private-id', name: '西館', people: [{ id: 'x', name: '佐藤', eligibility: 'future_state' }] },
    ] }),
    '/api/bulk-mail/records': () => json({ records, next_cursor: null }),
  });
  render(<BulkMailPage />);
  fireEvent.click(await screen.findByRole('button', { name: '西館' }));
  expect(screen.getByRole<HTMLInputElement>('checkbox', { name: /佐藤.*送信対象かどうかを確認できません/ }).disabled).toBe(true);
  expect(screen.getByRole<HTMLInputElement>('checkbox', { name: '西館の送信対象者を全員選択' }).disabled).toBe(true);
  expect(screen.getByRole('table', { name: '送信履歴' })).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/private-id|future_state|row-a|tenant_manager/);
});

it('explains address conflicts without showing the server message or accepting the selection', async () => {
  const fetch = server({
    '/api/bulk-mail/preview': () => json({ code: 'BULK_ADDRESS_CONFLICT', message: '地址冲突 raw@example.invalid' }, 409),
  });
  render(<BulkMailPage />);
  await screen.findByLabelText('件名');
  selectAllAndWrite();
  fireEvent.click(screen.getByRole('button', { name: '送信内容を確認' }));
  expect((await screen.findByRole('alert')).textContent).toContain('大文字と小文字だけが異なる');
  expect(document.body.textContent).not.toMatch(/地址冲突|raw@example.invalid|BULK_ADDRESS_CONFLICT/);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(fetch.mock.calls.some(([url]) => url.endsWith('/confirm'))).toBe(false);
});
