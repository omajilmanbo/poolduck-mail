import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import HomePage from '../app/page';

const office = '10CA1000';
const inactiveOffice = '10CA1001';
const personCode = '01K0ABC80001';
const devicePath = '/api/scan-events/device-1';
const missingPath = '/api/scan-adjustments/missing';
const reason = '合成调整原因';
const recordedAt = '2026-12-03T03:00:00.000Z';
const adjustment = { adjustment_id: 'change-1', reason, actor_user_id: 'synthetic-actor', recorded_at: recordedAt };
const device = {
  scan_event_id: 'device-1', location_id: office, person_code: personCode, person_name: 'Synthetic Person',
  scan_code: `E${personCode}`, received_at: '2026-12-02T14:59:00.000Z', status: 'sent',
  action: 'entry', effective_action: 'entry', effective_status: 'active', action_source: 'person_action_code',
  can_cancel: false, server_time: recordedAt, mail_job: { mail_job_id: 'original-mail', action: 'entry', status: 'sent' },
};
const manual = {
  adjustment_id: 'manual-1', kind: 'insert_missing_action', action_source: 'manual_adjustment',
  action: 'exit', effective_action: 'exit', occurred_at: '2026-12-02T14:59:00.000Z',
  location_id: office, person_code: personCode, person_name: 'Synthetic Person',
  scan_event_id: null, original_action: null, mail_job: null,
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function workspace(role: 'tenant_manager' | 'operator', handle: (url: URL, init?: RequestInit) => Response | Promise<Response> | undefined) {
  const fetch = vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    const result = await handle(url, init);
    if (result) return result;
    if (url.pathname === '/api/auth/me') return json({ user: { role, user_id: 'actor' } });
    if (url.pathname === '/api/license/check') return json({ status: 'active', can_send: true });
    if (url.pathname === '/api/bulk-mail/availability') return json({ available: false });
    if (url.pathname === '/api/locations') return json([office, inactiveOffice].map(location_id => ({
      location_id, location_code: location_id, location_name: location_id, is_active: location_id === office,
    })));
    if (url.pathname.endsWith('/people')) return json([{
      person_id: personCode, person_code: personCode, person_name: 'Synthetic Person', is_active: true,
    }, { person_id: 'inactive', person_code: 'inactive', person_name: 'Inactive Person', is_active: false }]);
    if (url.pathname === '/api/scan-events') return json({ items: [], next_cursor: null });
    throw new Error(`Unexpected request ${url.pathname}`);
  });
  vi.stubGlobal('fetch', fetch);
  render(<HomePage />);
  return fetch;
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('authorized scan history adjustments', () => {
  it('corrects a legacy device row at an inactive location without creating a scan or changing the mail snapshot', async () => {
    let version = 0;
    const legacy = { ...device, location_id: inactiveOffice, action: 'unknown', effective_action: 'unknown' };
    const fetch = workspace('tenant_manager', (url, init) => {
      const row = version ? { ...legacy, effective_action: 'exit', adjustment_kind: 'replace_action' } : legacy;
      if (url.pathname === '/api/scan-events') return json({ items: url.searchParams.get('location_id') === inactiveOffice ? [row] : [], next_cursor: null });
      if (url.pathname === devicePath) return json({ ...row, adjustment_version: version, adjustment: version ? adjustment : null });
      if (url.pathname === `${devicePath}/adjustments`) {
        expect(JSON.parse(String(init?.body))).toEqual({ location_id: inactiveOffice, person_code: personCode, expected_version: 0, action: 'exit', reason });
        expect(new Headers(init?.headers).get('Idempotency-Key')).toBeTruthy();
        version = 1;
        return json({ adjustment_id: 'change-1', version }, 201);
      }
    });
    await waitFor(() => expect((screen.getByTestId('location-select') as HTMLSelectElement).value).toBe(office));
    fireEvent.change(screen.getByTestId('location-select'), { target: { value: inactiveOffice } });
    expect((screen.getByTestId('scan-code-input') as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(await screen.findByRole('button', { name: 'スキャンの詳細を表示' }));
    expect(await screen.findByText('メールに記載された入退室区分')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('記録する入退室区分'), { target: { value: 'exit' } });
    fireEvent.change(screen.getByLabelText('変更理由'), { target: { value: reason } });
    expect(screen.getByText(/新たにメールは送信しません。送信待ちのメールの内容や送信予定は変わりません。/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '訂正を保存' }));
    expect(await screen.findByText('訂正済み')).toBeTruthy();
    expect(await screen.findByText(reason)).toBeTruthy();
    expect(screen.getByText('登録者のユーザーID')).toBeTruthy();
    expect(screen.getByText('登録日時')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/replace_action|legacy_unknown|person_action_code|actor_user_id/);
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST').map(([input]) => new URL(input).pathname)).toEqual([`${devicePath}/adjustments`]);
  });

  it('reuses the same request after an ambiguous manual save and refreshes only through authorized history', async () => {
    const writes: Array<{ key: string | null; body: string | undefined }> = [];
    let disconnect = () => {};
    const lostResponse = new Promise<Response>((_, reject) => { disconnect = () => reject(new TypeError('disconnected')); });
    const fetch = workspace('tenant_manager', (url, init) => {
      if (url.pathname === missingPath && init?.method === 'POST') {
        writes.push({ key: new Headers(init.headers).get('Idempotency-Key'), body: init.body as string });
        if (writes.length === 1) return lostResponse;
        return json({ adjustment_id: 'manual-1' }, 200);
      }
      if (url.pathname === missingPath) return json({ items: writes.length >= 2 ? [manual] : [], next_cursor: null });
      if (url.pathname === `${missingPath}/manual-1`) return json({ ...manual, ...adjustment, adjustment_id: 'manual-1' });
    });
    fireEvent.click(await screen.findByRole('tab', { name: '入退室の手動登録' }));
    fireEvent.click(await screen.findByRole('button', { name: '記録を追加' }));
    expect(screen.queryByRole('button', { name: /CSV出力/ })).toBeNull();
    expect(within(screen.getByLabelText('対象の利用者')).queryByRole('option', { name: /Inactive Person/ })).toBeNull();
    fireEvent.change(screen.getByLabelText('対象の利用者'), { target: { value: personCode } });
    const past = new Date(Date.now() - 3_600_000);
    const localMinute = new Date(past.getTime() - past.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
    fireEvent.change(screen.getByLabelText('入退室日時'), { target: { value: localMinute } });
    fireEvent.change(screen.getByLabelText('記録する入退室区分'), { target: { value: 'exit' } });
    fireEvent.change(screen.getByLabelText('変更理由'), { target: { value: reason } });
    expect(screen.getByText(/新たにメールは送信しません。送信待ちのメールの内容や送信予定は変わりません。/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '記録を保存' }));
    await waitFor(() => expect(writes).toHaveLength(1));
    fireEvent.click(screen.getByRole('tab', { name: '端末スキャン' }));
    fireEvent.click(screen.getByRole('tab', { name: '入退室の手動登録' }));
    fireEvent.click(await screen.findByRole('button', { name: '前回の入力内容を確認' }));
    expect((screen.getByRole('button', { name: '保存中…' }) as HTMLButtonElement).disabled).toBe(true);
    disconnect();
    expect(await screen.findByText(/保存結果を確認できませんでした/)).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: '保存を再試行' }));
    expect(await screen.findByRole('button', { name: '手動登録の詳細を表示' })).toBeTruthy();
    expect(writes[0].key).toBeTruthy();
    expect(writes[1]).toEqual(writes[0]);
    expect(JSON.parse(writes[0].body!)).toEqual({ location_id: office, person_code: personCode, occurred_at: new Date(localMinute).toISOString(), action: 'exit', reason });
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST').every(([url]) => new URL(url).pathname === missingPath)).toBe(true);
  });

  it('keeps adjustment details private for operators and removes stale results when access is revoked', async () => {
    let revoked = false;
    const fetch = workspace('operator', (url) => {
      if (url.pathname === '/api/scan-events') return json({ items: [{ ...device, effective_action: 'exit', adjustment_kind: 'replace_action' }], next_cursor: null });
      if (url.pathname === devicePath) return json({ ...device, effective_action: 'exit', adjustment_kind: 'replace_action', adjustment });
      if (url.pathname === missingPath) return revoked ? json({ message: reason }, 404) : json({ items: [{ ...manual, ...adjustment, adjustment_id: 'manual-1' }], next_cursor: 'older' });
      if (url.pathname === `${missingPath}/manual-1`) return revoked ? json({ message: reason }, 404) : json({ ...manual, ...adjustment, adjustment_id: 'manual-1' });
    });
    expect(await screen.findByText('訂正済み')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'スキャンの詳細を表示' }));
    await waitFor(() => expect(fetch.mock.calls.some(([input]) => new URL(input).pathname === devicePath)).toBe(true));
    fireEvent.click(screen.getByRole('tab', { name: '入退室の手動登録' }));
    fireEvent.click(await screen.findByRole('button', { name: '手動登録の詳細を表示' }));
    await waitFor(() => expect(fetch.mock.calls.some(([input]) => new URL(input).pathname === `${missingPath}/manual-1`)).toBe(true));
    expect(screen.queryByText(reason)).toBeNull();
    expect(screen.queryByText('synthetic-actor')).toBeNull();
    expect(screen.queryByRole('button', { name: '記録を追加' })).toBeNull();
    revoked = true;
    fireEvent.click(screen.getByRole('button', { name: '詳細を閉じる' }));
    fireEvent.click(screen.getByRole('button', { name: '手動登録の詳細を表示' }));
    expect(await screen.findByText('この拠点の手動登録の履歴を閲覧する権限がありません。')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '手動登録の詳細を表示' })).toBeNull();
    expect(screen.queryByText(reason)).toBeNull();
  });

  it.each([403, 404])('evicts all three location views after a manual list %s and ignores older responses', async (status) => {
    let refreshDevice = false;
    let allowed = true;
    let resolveStaleDevice!: (value: Response) => void;
    const staleDevice = new Promise<Response>(resolve => { resolveStaleDevice = resolve; });
    let peopleChecks = 0;
    const fetch = workspace('operator', (url) => {
      if (url.pathname.endsWith('/people')) {
        peopleChecks += 1;
        return json([{ person_id: 'p1', person_code: personCode, person_name: allowed && peopleChecks === 1 ? 'Cached Mapping' : 'Fresh Mapping', is_active: true }]);
      }
      if (url.pathname === '/api/scan-events') {
        if (refreshDevice) { refreshDevice = false; return staleDevice; }
        return json({ items: [{ ...device, person_name: peopleChecks <= 1 ? 'Cached Scan' : 'Fresh Scan' }], next_cursor: null });
      }
      if (url.pathname === missingPath) return allowed ? json({ items: [manual], next_cursor: null }) : json({ message: reason }, status);
    });
    await screen.findByText('Cached Mapping');
    await screen.findByText('Cached Scan');
    fireEvent.change(screen.getByTestId('location-select'), { target: { value: office } });
    refreshDevice = true;
    fireEvent.click(screen.getByTestId('history-refresh'));
    fireEvent.click(screen.getByRole('tab', { name: '入退室の手動登録' }));
    await screen.findByRole('button', { name: '手動登録の詳細を表示' });
    allowed = false;
    fireEvent.click(screen.getByRole('button', { name: '手動登録の履歴を更新' }));
    await screen.findByText('この拠点の手動登録の履歴を閲覧する権限がありません。');
    expect(screen.queryByText('Cached Mapping')).toBeNull();
    expect(screen.queryByText('Cached Scan')).toBeNull();
    expect(screen.queryByText('Fresh Mapping')).toBeNull();
    expect(screen.queryByRole('button', { name: '手動登録の詳細を表示' })).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: '端末スキャン' }));
    await act(async () => resolveStaleDevice(json({ items: [{ ...device, person_name: 'Late Scan' }], next_cursor: null })));
    expect(screen.queryByText('Late Scan')).toBeNull();
    expect(screen.queryByText('Fresh Scan')).toBeNull();
    expect((screen.getByTestId('scan-code-input') as HTMLInputElement).disabled).toBe(true);

    allowed = true;
    fireEvent.click(screen.getByRole('button', { name: '拠点の権限を再確認' }));
    await screen.findByText('Fresh Mapping');
    await screen.findByText('Fresh Scan');
    fireEvent.click(screen.getByRole('tab', { name: '入退室の手動登録' }));
    await screen.findByRole('button', { name: '手動登録の詳細を表示' });
    expect(fetch.mock.calls.some(([input]) => new URL(input).pathname === missingPath)).toBe(true);
  });

  it('honors a late denial after leaving the manual tab and discards the pending people response', async () => {
    let resolveManual!: (value: Response) => void;
    const manualResponse = new Promise<Response>(resolve => { resolveManual = resolve; });
    let resolvePeople!: (value: Response) => void;
    const pendingPeople = new Promise<Response>(resolve => { resolvePeople = resolve; });
    let peopleChecks = 0;
    let manualChecks = 0;
    const fetch = workspace('operator', url => {
      if (url.pathname.endsWith('/people')) return ++peopleChecks === 1 ? pendingPeople : json([], 404);
      if (url.pathname === '/api/scan-events') return json({ items: [{ ...device, person_name: 'Earlier Scan' }], next_cursor: null });
      if (url.pathname === missingPath) return ++manualChecks === 1 ? manualResponse : json({}, 404);
    });
    await screen.findByText('Earlier Scan');
    fireEvent.click(screen.getByRole('tab', { name: '入退室の手動登録' }));
    await waitFor(() => expect(manualChecks).toBe(1));
    fireEvent.click(screen.getByRole('tab', { name: '端末スキャン' }));
    await act(async () => resolveManual(json({}, 404)));
    await screen.findByText('この拠点のスキャン履歴を閲覧する権限がありません。');
    await act(async () => resolvePeople(json([{ person_id: 'p1', person_name: 'Late Mapping' }])));
    expect(screen.queryByText('Earlier Scan')).toBeNull();
    expect(screen.queryByText('Late Mapping')).toBeNull();
    expect(fetch.mock.calls.filter(([input]) => new URL(input).pathname.endsWith('/people'))).toHaveLength(2);
  });

  it('honors a late denial when the same location is selected again in the same session', async () => {
    let resolveOld!: (value: Response) => void;
    const oldRead = new Promise<Response>(resolve => { resolveOld = resolve; });
    let officeReads = 0;
    let revoked = false;
    workspace('operator', url => {
      if (url.pathname === '/api/scan-events') return json({ items: [device], next_cursor: null });
      if (url.pathname !== missingPath) return undefined;
      if (url.searchParams.get('location_id') !== office) return json({ items: [], next_cursor: null });
      if (++officeReads === 1) return oldRead;
      return revoked ? json({}, 404) : json({ items: [manual], next_cursor: null });
    });
    fireEvent.click(await screen.findByRole('tab', { name: '入退室の手動登録' }));
    await waitFor(() => expect(officeReads).toBe(1));
    fireEvent.change(screen.getByTestId('location-select'), { target: { value: inactiveOffice } });
    await screen.findByText('手動登録の履歴はありません');
    fireEvent.change(screen.getByTestId('location-select'), { target: { value: office } });
    await screen.findByRole('button', { name: '手動登録の詳細を表示' });
    revoked = true;
    await act(async () => resolveOld(json({}, 404)));
    await screen.findByText('この拠点の手動登録の履歴を閲覧する権限がありません。');
    expect(screen.queryByText('Synthetic Person')).toBeNull();
    expect(screen.queryByRole('button', { name: '手動登録の詳細を表示' })).toBeNull();
  });

  it.each([403, 404])('blocks all location data when device history first returns %s and verifies before restoring it', async (status) => {
    let revoked = false;
    let peopleReads = 0;
    let resolvePeople!: (value: Response) => void;
    const oldPeople = new Promise<Response>(resolve => { resolvePeople = resolve; });
    const person = (name: string) => json([{ person_id: personCode, person_code: personCode, person_name: name, is_active: true }]);
    workspace('operator', url => {
      if (url.pathname.endsWith('/people')) {
        peopleReads += 1;
        if (peopleReads === 1) return status === 403 ? person('Cached Mapping') : oldPeople;
        return revoked ? json({}, 404) : person('Fresh Mapping');
      }
      if (url.pathname === '/api/scan-events') return revoked ? json({}, status) : json({ items: [device], next_cursor: null });
      if (url.pathname === missingPath) return revoked ? json({}, 404) : json({ items: [manual], next_cursor: null });
    });
    await screen.findByText('Synthetic Person');
    if (status === 403) await screen.findByText('Cached Mapping');
    fireEvent.click(screen.getByRole('tab', { name: '入退室の手動登録' }));
    await screen.findByRole('button', { name: '手動登録の詳細を表示' });
    fireEvent.click(screen.getByRole('tab', { name: '端末スキャン' }));
    revoked = true;
    fireEvent.click(screen.getByTestId('history-refresh'));
    await screen.findByText('この拠点のスキャン履歴を閲覧する権限がありません。');
    await act(async () => resolvePeople(person('Late Mapping')));
    expect(screen.queryByText('Cached Mapping')).toBeNull();
    expect(screen.queryByText('Late Mapping')).toBeNull();
    expect(screen.queryByText('Synthetic Person')).toBeNull();
    expect((screen.getByTestId('scan-code-input') as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('tab', { name: '入退室の手動登録' }));
    expect(screen.queryByRole('button', { name: '手動登録の詳細を表示' })).toBeNull();

    revoked = false;
    fireEvent.click(screen.getByRole('button', { name: '拠点の権限を再確認' }));
    await screen.findByText('Fresh Mapping');
    await screen.findByRole('button', { name: '手動登録の詳細を表示' });
    expect((screen.getByTestId('scan-code-input') as HTMLInputElement).disabled).toBe(false);
  });

  it('honors an older device denial while a newer filter in the same location awaits a response', async () => {
    let rejectEarlier!: (value: Response) => void;
    let resolveNewer!: (value: Response) => void;
    const earlier = new Promise<Response>(resolve => { rejectEarlier = resolve; });
    const newer = new Promise<Response>(resolve => { resolveNewer = resolve; });
    let holdEarlier = false;
    const fetch = workspace('operator', url => {
      if (url.pathname !== '/api/scan-events') return undefined;
      if (url.searchParams.has('status')) return newer;
      if (holdEarlier) return earlier;
      return json({ items: [{ ...device, person_name: 'Cached Device' }], next_cursor: null });
    });
    await screen.findByText('Cached Device');
    await screen.findByText('Synthetic Person');
    holdEarlier = true;
    fireEvent.click(screen.getByTestId('history-refresh'));
    fireEvent.change(screen.getByTestId('history-status-filter'), { target: { value: 'sent' } });
    await waitFor(() => expect(fetch.mock.calls.some(([input]) => new URL(input).searchParams.has('status'))).toBe(true));
    await act(async () => rejectEarlier(json({}, 403)));
    await screen.findByText('この拠点のスキャン履歴を閲覧する権限がありません。');
    await act(async () => resolveNewer(json({ items: [{ ...device, person_name: 'Late Filtered Device' }], next_cursor: null })));
    expect(screen.queryByText('Late Filtered Device')).toBeNull();
    expect(screen.queryByText('Synthetic Person')).toBeNull();
    expect((screen.getByTestId('scan-code-input') as HTMLInputElement).disabled).toBe(true);
  });

  it('discards a device denial from the previous selection after A → B → A and a fresh read', async () => {
    let finishOld!: (response: Response) => void;
    const oldRead = new Promise<Response>(resolve => { finishOld = resolve; });
    let hold = false;
    let reads = 0;
    workspace('operator', url => {
      if (url.pathname !== '/api/scan-events') return undefined;
      if (hold) { hold = false; return oldRead; }
      const atOffice = url.searchParams.get('location_id') === office;
      return json({ items: [{ ...device, person_name: atOffice ? `Office Read ${++reads}` : 'Other Location' }], next_cursor: null });
    });
    await screen.findByText('Office Read 1');
    hold = true;
    fireEvent.click(screen.getByTestId('history-refresh'));
    fireEvent.change(screen.getByTestId('location-select'), { target: { value: inactiveOffice } });
    await screen.findByText('Other Location');
    fireEvent.change(screen.getByTestId('location-select'), { target: { value: office } });
    await screen.findByText('Office Read 2');
    await act(async () => finishOld(json({}, 404)));
    expect(screen.getByText('Office Read 2')).toBeTruthy();
    expect((screen.getByTestId('scan-code-input') as HTMLInputElement).disabled).toBe(false);
  });

  it.each(['pending', 'loaded', 'filtered'] as const)('retains the cancellation row after deduplication when history is %s', async (history) => {
    let scans = 0;
    let resolveHistory!: (response: Response) => void;
    const delayedHistory = new Promise<Response>(resolve => { resolveHistory = resolve; });
    const cancelUntil = new Date(Date.now() + 8_000).toISOString();
    const fetch = workspace('operator', (url, init) => {
      if (url.pathname === missingPath) return json({ items: [], next_cursor: null });
      if (url.pathname === '/api/scan-events' && init?.method === 'POST') {
        scans += 1;
        return json({ ...device, person_code: personCode, scan_event_id: 'new-scan', mail_job_id: 'new-mail',
          status: 'waiting', mail_status: 'waiting', can_cancel: true, server_time: new Date().toISOString(),
          deduplicated: scans > 1, cancel_until: cancelUntil }, 201);
      }
      if (url.pathname === '/api/scan-events' && scans) {
        if (url.searchParams.has('status')) return json({ items: [], next_cursor: null });
        if (history !== 'pending' && scans === 1) return json({ items: [{ ...device, scan_event_id: 'new-scan', person_name: 'Authoritative Person',
          status: 'waiting', mail_status: 'waiting', can_cancel: true, server_time: new Date().toISOString(), cancel_until: cancelUntil,
          mail_job: { ...device.mail_job, mail_job_id: 'new-mail', status: 'waiting' } }], next_cursor: null });
        return delayedHistory;
      }
      if (url.pathname === '/api/scan-events/new-scan/cancel') return json({
        scan_event_id: 'new-scan', mail_job_id: 'new-mail', mail_status: 'canceled', effective_status: 'canceled',
        canceled_at: new Date().toISOString(), server_time: new Date().toISOString(),
      });
    });
    fireEvent.click(await screen.findByRole('tab', { name: '入退室の手動登録' }));
    await screen.findByText('手動登録の履歴はありません');
    fireEvent.change(screen.getByTestId('scan-code-input'), { target: { value: `E${personCode}` } });
    fireEvent.click(screen.getByTestId('scan-submit'));
    expect(await screen.findByRole('tab', { name: '端末スキャン', selected: true })).toBeTruthy();
    expect(await screen.findByRole('button', { name: /スキャンと送信を取り消す/ })).toBeTruthy();
    if (history !== 'pending') await screen.findByText('Authoritative Person');
    if (history === 'filtered') {
      fireEvent.change(screen.getByTestId('history-status-filter'), { target: { value: 'sent' } });
      await screen.findByText('スキャン履歴はありません');
    }
    fireEvent.change(screen.getByTestId('scan-code-input'), { target: { value: `E${personCode}` } });
    fireEvent.click(screen.getByTestId('scan-submit'));
    await waitFor(() => {
      expect(scans).toBe(2);
      expect((screen.getByTestId('scan-code-input') as HTMLInputElement).value).toBe('');
    });
    const table = screen.getByRole('table', { name: 'スキャン履歴' });
    expect(within(table).getAllByText('送信待ち（取消期間中）', { exact: true })).toHaveLength(1);
    const cancel = await screen.findByRole('button', { name: /スキャンと送信を取り消す/ });
    expect((cancel as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(cancel);
    expect(await screen.findByText('有効な記録なし')).toBeTruthy();
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST').map(([input]) => new URL(input).pathname))
      .toEqual(['/api/scan-events', '/api/scan-events', '/api/scan-events/new-scan/cancel']);
    await act(async () => resolveHistory(json({ items: [], next_cursor: null })));
  });

  it('does not restore cancellation from a stale waiting receipt after authoritative cancellation', async () => {
    let scans = 0;
    let finishRead!: (value: Response) => void;
    const pendingRead = new Promise<Response>(resolve => { finishRead = resolve; });
    const canceled = { ...device, status: 'canceled', effective_status: 'canceled', effective_action: null };
    workspace('operator', (url, init) => {
      if (url.pathname !== '/api/scan-events') return undefined;
      if (init?.method !== 'POST') return scans ? pendingRead : json({ items: [canceled], next_cursor: null });
      scans += 1;
      return json({ ...device, status: 'waiting', mail_status: 'waiting', deduplicated: true, can_cancel: true,
        server_time: new Date().toISOString(), cancel_until: new Date(Date.now() + 8_000).toISOString() }, 201);
    });
    await screen.findByText('有効な記録なし');
    fireEvent.change(screen.getByTestId('scan-code-input'), { target: { value: `E${personCode}` } });
    fireEvent.click(screen.getByTestId('scan-submit'));
    await waitFor(() => expect((screen.getByTestId('scan-code-input') as HTMLInputElement).value).toBe(''));
    expect(scans).toBe(1);
    expect(screen.queryByRole('button', { name: /スキャンと送信を取り消す/ })).toBeNull();
    await act(async () => finishRead(json({ items: [canceled], next_cursor: null })));
    expect(await screen.findByText('有効な記録なし')).toBeTruthy();
  });

  it('does not display a delayed scan receipt in a different location', async () => {
    let finishScan!: (value: Response) => void;
    const receipt = new Promise<Response>(resolve => { finishScan = resolve; });
    const fetch = workspace('operator', (url, init) => {
      if (url.pathname !== '/api/scan-events') return undefined;
      if (init?.method === 'POST') return receipt;
      const atOffice = url.searchParams.get('location_id') === office;
      return json({ items: [{ ...device, person_name: atOffice ? 'Office History' : 'Other History' }], next_cursor: null });
    });
    await screen.findByText('Office History');
    fireEvent.change(screen.getByTestId('scan-code-input'), { target: { value: `E${personCode}` } });
    fireEvent.click(screen.getByTestId('scan-submit'));
    await waitFor(() => expect(fetch.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true));
    fireEvent.change(screen.getByTestId('location-select'), { target: { value: inactiveOffice } });
    await screen.findByText('Other History');
    await act(async () => finishScan(json({ ...device, mail_job_id: 'old-location-mail', status: 'waiting', mail_status: 'waiting', can_cancel: true,
      server_time: new Date().toISOString(), cancel_until: new Date(Date.now() + 8_000).toISOString() }, 201)));
    const table = screen.getByRole('table', { name: 'スキャン履歴' });
    expect(within(table).getAllByRole('row')).toHaveLength(2);
    expect(within(table).getByRole('cell', { name: 'Other History' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /スキャンと送信を取り消す/ })).toBeNull();
  });

  it('rejects an unsupported calendar date before sending a manual-history query', async () => {
    const fetch = workspace('operator', url => url.pathname === missingPath ? json({ items: [], next_cursor: null }) : undefined);
    fireEvent.click(await screen.findByRole('tab', { name: '入退室の手動登録' }));
    await screen.findByText('手動登録の履歴はありません');
    fireEvent.change(screen.getByLabelText('入退室日（終了）'), { target: { value: '9999-12-31' } });
    expect(await screen.findByText('有効な入退室日を選択してください。')).toBeTruthy();
    expect(fetch.mock.calls.filter(([url]) => new URL(url).pathname === missingPath)).toHaveLength(1);
  });

  it('filters only manual history by local occurrence dates and resets its cursor', async () => {
    const queries: URLSearchParams[] = [];
    workspace('operator', (url) => {
      if (url.pathname === missingPath) {
        queries.push(url.searchParams);
        return json({ items: [], next_cursor: 'older' });
      }
    });
    fireEvent.click(await screen.findByRole('tab', { name: '入退室の手動登録' }));
    const panel = screen.getByRole('tabpanel', { name: '入退室の手動登録' });
    const next = within(panel).getByRole('button', { name: '次へ' });
    await waitFor(() => expect((next as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(next);
    await waitFor(() => expect(queries.at(-1)?.get('cursor')).toBe('older'));
    fireEvent.change(within(panel).getByLabelText('入退室日（開始）'), { target: { value: '2026-12-02' } });
    fireEvent.change(within(panel).getByLabelText('入退室日（終了）'), { target: { value: '2026-12-02' } });
    await waitFor(() => expect(Object.fromEntries(queries.at(-1)!)).toEqual({
      location_id: office, limit: '25', occurred_from: new Date(2026, 11, 2).toISOString(),
      occurred_before: new Date(2026, 11, 3).toISOString(),
    }));
  });

  it('reloads a conflicting device version and refuses to submit for a canceled or mismatched record', async () => {
    let revision = 0;
    let detailLocation = office;
    let canceled = false;
    const writes: number[] = [];
    const fetch = workspace('tenant_manager', (url, init) => {
      if (url.pathname === '/api/scan-events') return json({ items: [device], next_cursor: null });
      if (url.pathname === devicePath) {
        return json({ ...device, location_id: detailLocation, effective_action: canceled ? null : revision ? 'exit' : 'entry',
          effective_status: canceled ? 'canceled' : 'active', adjustment_version: revision });
      }
      if (url.pathname === `${devicePath}/adjustments`) {
        writes.push(JSON.parse(String(init?.body)).expected_version);
        revision = 1;
        return json({ code: 'SCAN_ADJUSTMENT_VERSION_CONFLICT', message: reason }, 409);
      }
    });
    fireEvent.click(await screen.findByRole('button', { name: 'スキャンの詳細を表示' }));
    fireEvent.change(await screen.findByLabelText('記録する入退室区分'), { target: { value: 'exit' } });
    fireEvent.change(screen.getByLabelText('変更理由'), { target: { value: reason } });
    fireEvent.click(screen.getByRole('button', { name: '訂正を保存' }));
    expect(await screen.findByText('記録が更新されました。最新の入退室区分を確認し、もう一度入力してください。')).toBeTruthy();
    expect(within(await screen.findByLabelText('記録する入退室区分')).queryByRole('option', { name: '退室' })).toBeNull();
    expect(screen.queryByText(reason)).toBeNull();
    expect(writes).toEqual([0]);

    fireEvent.click(screen.getByRole('button', { name: '詳細を閉じる' }));
    canceled = true;
    fireEvent.click(await screen.findByRole('button', { name: 'スキャンの詳細を表示' }));
    expect(await screen.findByText('なし（スキャンをキャンセル済み）')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '訂正を保存' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '詳細を閉じる' }));
    detailLocation = inactiveOffice;
    fireEvent.click(screen.getByRole('button', { name: 'スキャンの詳細を表示' }));
    expect(await screen.findByText('このスキャン記録は閲覧できません。')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '訂正を保存' })).toBeNull();
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  });
});
