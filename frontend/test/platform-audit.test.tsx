import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PlatformAuditPage from '../app/platform/audit/page';

const item = (n: number) => ({
  audit_id: `b1000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  platform_admin_id: 'a1000000-0000-4000-8000-000000000001',
  target_tenant_id: null, target_tenant: null,
  action: 'platform.tenant.staging_deleted', resource_type: 'tenant',
  resource_id: 'a3000000-0000-4000-8000-000000000001', result: 'success',
  metadata: { reason: 'DELETED' }, created_at: '2026-10-22T00:00:00.000Z',
});
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { 'content-type': 'application/json' },
});

describe('platform audit page', () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it('filters, pages backward and forward, and shows only API safe fields', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json({ items: [item(1)], next_cursor: 'cursor-one' }))
      .mockResolvedValueOnce(json({ items: [item(2)], next_cursor: null }))
      .mockResolvedValueOnce(json({ items: [item(1)], next_cursor: 'cursor-one' }))
      .mockResolvedValueOnce(json({ items: [], next_cursor: null }));
    vi.stubGlobal('fetch', fetchMock);
    render(<PlatformAuditPage />);
    expect(await screen.findByRole('heading', { name: '運営操作履歴' })).toBeTruthy();
    await screen.findByRole('cell', { name: '検証環境のテナント削除完了' });
    expect(screen.getByText('削除済みテナント')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '詳細を表示' }));
    expect(screen.getByText('削除済み')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/platform\.|DELETED|reason|success|0000-4000/);
    fireEvent.click(screen.getByRole('button', { name: '次のページ' }));
    expect(screen.queryByRole('region', { name: '操作の詳細' })).toBeNull();
    await waitFor(() => expect(String(fetchMock.mock.calls[1][0])).toContain('cursor=cursor-one'));
    fireEvent.click(screen.getByRole('button', { name: '前のページ' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    fireEvent.change(screen.getByLabelText('操作の種類'), { target: { value: 'platform.tenant.create' } });
    fireEvent.change(screen.getByLabelText('結果'), { target: { value: 'denied' } });
    fireEvent.change(screen.getByLabelText('管理者ID'), { target: { value: item(1).platform_admin_id } });
    fireEvent.change(screen.getByLabelText('対象テナントID'), { target: { value: item(1).resource_id } });
    fireEvent.click(screen.getByRole('button', { name: '検索' }));
    await waitFor(() => expect(String(fetchMock.mock.calls[3][0])).toContain('action=platform.tenant.create'));
    expect(Object.fromEntries(new URL(fetchMock.mock.calls[3][0]).searchParams)).toEqual({
      limit: '25', action: 'platform.tenant.create', result: 'denied',
      platform_admin_id: item(1).platform_admin_id, target_tenant_id: item(1).resource_id,
    });
    await waitFor(() => expect(screen.getByText(/条件に一致する操作履歴はありません/)).toBeTruthy());
  });

  it('shows loading failure without forwarding server text', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json({ message: '暂不可用' }, 503)));
    render(<PlatformAuditPage />);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('操作履歴を読み込めませんでした。もう一度お試しください。'));
  });

  it('keeps business identifiers and known counts while hiding raw codes and untrusted details', async () => {
    const log = {
      ...item(1), action: 'platform.future', resource_type: 'new_type', result: 'new_result',
      target_tenant: { tenant_code: '10CA000001', name: '西館 [redacted-email]', status: 'active' },
      metadata: { environment: 'production', reason: 'UNKNOWN_REASON', counts: {
        people: 3, users: 1, devices: -1, locations: 'unsafe', future_key: 7,
      }, password: 'secret' },
    };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json({ items: [log], next_cursor: null })));
    render(<PlatformAuditPage />);
    await screen.findByText('10CA000001・西館 非表示');
    expect(screen.getByText('不明な操作')).toBeTruthy();
    expect(screen.getByText('不明な対象')).toBeTruthy();
    expect(screen.getByText('結果不明')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '詳細を表示' }));
    expect(screen.getByText('本番環境・理由不明・利用者 3件・ユーザー 1件')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/0000-4000|platform\.|new_|active|redacted|production|UNKNOWN_REASON|secret|unsafe|future_key|-1|7件/);
    fireEvent.click(screen.getByRole('button', { name: '閉じる' }));
    expect(screen.queryByRole('region', { name: '操作の詳細' })).toBeNull();
  });

  it('keeps the public tenant code without exposing the deleted tenant placeholder', async () => {
    const log = {
      ...item(1), action: 'platform.tenant.purged',
      target_tenant: { tenant_code: '10CA000002', name: '[deleted tenant internal-id]', status: 'purged' },
    };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json({ items: [log], next_cursor: null })));
    render(<PlatformAuditPage />);
    await screen.findByText('10CA000002・削除済みテナント');
    expect(document.body.textContent).not.toMatch(/deleted tenant|internal-id|purged/);
  });

  it('rejects reversed dates before querying and shows Japanese filter errors', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(json({ items: [], next_cursor: null }))
      .mockResolvedValueOnce(json({ message: '时间范围无效', code: 'INVALID_AUDIT_RANGE' }, 400));
    vi.stubGlobal('fetch', fetch);
    render(<PlatformAuditPage />);
    await screen.findByText(/条件に一致する操作履歴はありません/);
    fireEvent.change(screen.getByLabelText('開始日時'), { target: { value: '2026-11-17T12:00' } });
    fireEvent.change(screen.getByLabelText('終了日時'), { target: { value: '2026-11-17T11:00' } });
    fireEvent.click(screen.getByRole('button', { name: '検索' }));
    expect(screen.getByRole('alert').textContent).toBe('開始日時は終了日時以前に設定してください。');
    expect(fetch).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByLabelText('開始日時'), { target: { value: '2026-11-17T10:00' } });
    fireEvent.click(screen.getByRole('button', { name: '検索' }));
    await screen.findByText('検索条件を確認し、もう一度検索してください。');
  });
});
