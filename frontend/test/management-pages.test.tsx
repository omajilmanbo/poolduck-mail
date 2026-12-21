import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ChangePasswordPage from '../app/change-password/page';
import PeoplePage, { canManagePeople } from '../app/people/page';
import LocationsPage, { canManageLocations } from '../app/locations/page';
import { deletionDaysRemaining } from '../src/deletion';

const locationId = '44444444-4444-4444-8444-444444444444';
const personId = '01K0ABC70001';

describe('management pages', () => {
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('keeps list email masked and reveals the full value only in the controlled edit form', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/auth/me')) return json({ user: { role: 'operator' } });
      if (url.endsWith('/api/locations')) return json([{ location_id: locationId, location_code: 'A', location_name: 'Office A', type: 'office', is_active: true }]);
      if (url.endsWith(`/people/${personId}`)) return json({ person_id: personId, person_code: personId, location_id: locationId, person_name: 'Person', scan_code: personId, email: 'person@example.local', email_masked: 'p***n@example.local', is_active: true });
      if (url.includes('/people?include_deleted=true')) return json([{ person_id: personId, person_code: personId, person_name: 'Person', scan_code: personId, email_masked: 'p***n@example.local', is_active: true }]);
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<PeoplePage />);
    expect(await screen.findByText('p***n@example.local')).not.toBeNull();
    expect(screen.getByRole('heading', { name: '生徒名簿' })).toBeTruthy();
    expect(screen.getByRole('textbox', { name: '生徒名' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '生徒を追加' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '入退室コードを表示' })).not.toBeNull();
    expect(screen.queryByLabelText('scan_code')).toBeNull();
    expect(screen.queryByDisplayValue('person@example.local')).toBeNull();
    fireEvent.click(screen.getByText('編集'));
    expect(await screen.findByDisplayValue('person@example.local')).not.toBeNull();
    expect((screen.getByLabelText('通知先メールアドレス') as HTMLInputElement).type).toBe('email');
  });

  it('shows a stop-impact confirmation before soft-deactivation', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/auth/me')) return json({ user: { role: 'operator' } });
      if (url.endsWith('/api/locations')) return json([{ location_id: locationId, location_code: 'A', location_name: 'Office A', type: 'office', is_active: true }]);
      if (url.endsWith(`/people/${personId}`) && init?.method === 'DELETE') return json({ is_active: false });
      if (url.includes('/people?include_deleted=true')) return json([{ person_id: personId, person_code: personId, person_name: 'Person', scan_code: personId, email_masked: 'p***n@example.local', is_active: true }]);
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<PeoplePage />);
    fireEvent.click(await screen.findByRole('button', { name: '停止' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining(`/people/${personId}`), expect.objectContaining({ method: 'DELETE' }),
    ));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('これまでの履歴は残ります'));
  });

  it('distinguishes stopping a classroom from cancelling a scan notification', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/auth/me')) return json({ user: { role: 'tenant_manager' } });
      if (url.endsWith('/api/locations?include_deleted=true')) {
        return json([{ location_id: '10CA1001', location_code: '10CA1001', location_name: '桜台教室', is_active: true }]);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<LocationsPage />);
    fireEvent.click(await screen.findByRole('button', { name: '停止' }));
    expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/取り消せるとは限りません.*取消期間内に「スキャンと送信を取り消す」/));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('keeps the original location name and explains conflicts without exposing server details', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/auth/me')) return json({ user: { role: 'tenant_manager' } });
      if (url.endsWith('/api/locations?include_deleted=true')) {
        return json([{ location_id: '10CA1001', location_code: '10CA1001', location_name: '上海办公室', is_active: true }]);
      }
      if (url.endsWith('/api/locations/10CA1001') && init?.method === 'PATCH') {
        return json({ code: 'LOCATION_NAME_CONFLICT', message: '地点名称重复 location_name' }, 409);
      }
      throw new Error(`Unexpected URL: ${url}`);
    }));
    render(<LocationsPage />);
    expect(screen.getByText('権限を確認しています…')).not.toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: '編集' }));
    expect(screen.getByLabelText('教室名')).toHaveProperty('value', '上海办公室');
    fireEvent.change(screen.getByLabelText('教室名'), { target: { value: 'Tokyo' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect((await screen.findByRole('alert')).textContent).toBe('この教室名はすでに使われています。別の名前を入力してください。');
    expect(screen.getByText('上海办公室')).not.toBeNull();
  });

  it('keeps a denied person detail private and allows a retry', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/auth/me')) return json({ user: { role: 'operator' } });
      if (url.endsWith('/api/locations')) return json([{ location_id: locationId, location_name: 'Tokyo', is_active: true }]);
      if (url.includes('/people?include_deleted=true')) {
        return json([{ person_id: personId, person_code: personId, person_name: 'Person', is_active: true }]);
      }
      if (url.endsWith(`/people/${personId}`)) {
        return json({ code: 'LOCATION_NOT_FOUND', message: '其他租户 location_id person@example.local' }, 404);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<PeoplePage />);
    fireEvent.click(await screen.findByRole('button', { name: '編集' }));
    expect((await screen.findByRole('alert')).textContent).toBe('教室が見つからないか、アクセス権限がありません。');
    expect(screen.getByLabelText('通知先メールアドレス')).toHaveProperty('value', '');
    expect(screen.getByRole('button', { name: '保存' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('button', { name: '再試行' })).not.toBeNull();
  });

  it('confirms the deletion window and reports an expired restore in Japanese', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    let scheduled = false;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/auth/me')) return json({ user: { role: 'tenant_manager' } });
      if (url.endsWith('/api/locations?include_deleted=true')) {
        return json([{
          location_id: '10CA1001', location_code: '10CA1001', location_name: 'Tokyo', is_active: !scheduled,
          deletion_status: scheduled ? 'scheduled' : null,
          purge_after: scheduled ? new Date(Date.now() + 86_400_000).toISOString() : null,
        }]);
      }
      if (url.endsWith('/10CA1001/delete') && init?.method === 'POST') {
        scheduled = true;
        return json({});
      }
      if (url.endsWith('/10CA1001/restore') && init?.method === 'POST') {
        return json({ code: 'DELETION_RESTORE_EXPIRED', message: '不可恢复' }, 409);
      }
      throw new Error(`Unexpected URL: ${url}`);
    }));
    render(<LocationsPage />);
    fireEvent.click(await screen.findByRole('button', { name: '削除' }));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('14日以内は復元できます'));
    expect((await screen.findByRole('status')).textContent).toContain('教室を削除しました。');
    expect(screen.getByText('削除予定（残り1日）')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '復元' }));
    expect((await screen.findByRole('alert')).textContent).toBe('14日間の復元期限を過ぎたため、復元できません。');
  });

  it('checks password confirmation locally and hides unknown server errors', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/auth/me')) return json({ user: { must_change_password: true } });
      if (url.endsWith('/api/auth/change-initial-password') && init?.method === 'POST') {
        return json({ code: 'UNKNOWN_ERROR', message: '修改失败 new_password' }, 500);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<ChangePasswordPage />);
    expect(screen.getByText('ログイン状態を確認しています…')).not.toBeNull();
    const password = await screen.findByLabelText('新しいパスワード');
    const confirmation = screen.getByLabelText('確認用パスワード');
    const submit = screen.getByRole('button', { name: '変更して再ログイン' });
    fireEvent.change(password, { target: { value: 'example123' } });
    fireEvent.change(confirmation, { target: { value: 'example456' } });
    fireEvent.click(submit);
    expect(screen.getByRole('alert').textContent).toContain('一致しません');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fireEvent.change(confirmation, { target: { value: 'example123' } });
    fireEvent.click(submit);
    expect((await screen.findByRole('alert')).textContent).toBe('パスワードを変更できませんでした。もう一度お試しください。');
    expect(fetchMock.mock.calls[1][1]?.body).toBe(JSON.stringify({ new_password: 'example123' }));
  });

  it('allows only tenant_manager to render location management actions', () => {
    expect(canManageLocations('tenant_manager')).toBe(true);
    expect(canManageLocations('operator')).toBe(false);
    expect(canManagePeople('operator')).toBe(true);
    expect(canManagePeople('viewer')).toBe(false);
    expect(canManagePeople('platform_admin')).toBe(false);
    expect(canManageLocations('platform_admin')).toBe(false);
  });

  it('creates a location from its name only and reactivates inactive locations', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/auth/me')) return json({ user: { role: 'tenant_manager' } });
      if (url.endsWith('/api/locations') && init?.method === 'POST') {
        expect(JSON.parse(String(init.body))).toEqual({ location_name: 'Tokyo' });
        return json({ location_id: 'A1B2C3D4', location_code: 'A1B2C3D4', location_name: 'Tokyo', type: 'location', is_active: true });
      }
      if (url.endsWith('/api/locations?include_deleted=true')) return json([{ location_id: 'A1B2C3D4', location_code: 'A1B2C3D4', location_name: 'Tokyo', type: 'location', is_active: false }]);
      if (url.endsWith('/api/locations/A1B2C3D4/reactivate')) return json({ is_active: true });
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    vi.stubGlobal('fetch', fetchMock);
    render(<LocationsPage />);

    expect(await screen.findByText('A1B2C3D4')).not.toBeNull();
    expect(screen.queryByPlaceholderText('教室コード')).toBeNull();
    expect(screen.queryByText('office')).toBeNull();
    fireEvent.change(screen.getByPlaceholderText('教室名'), { target: { value: 'Tokyo' } });
    fireEvent.click(screen.getByRole('button', { name: '教室を追加' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/api/locations'),
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ location_name: 'Tokyo' }) }),
    ));
    const reactivate = await waitFor(() => {
      const button = screen.getByRole<HTMLButtonElement>('button', { name: '再開' });
      expect(button.disabled).toBe(false);
      return button;
    });
    fireEvent.click(reactivate);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/api/locations/A1B2C3D4/reactivate'),
      expect.objectContaining({ method: 'POST' }),
    ));
  });

  it('reactivates an inactive person from the people page', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/auth/me')) return json({ user: { role: 'operator' } });
      if (url.endsWith('/api/locations')) return json([{ location_id: locationId, location_code: 'A1B2C3D4', location_name: 'Tokyo', type: 'location', is_active: true }]);
      if (url.endsWith(`/people/${personId}/reactivate`) && init?.method === 'POST') return json({ is_active: true });
      if (url.includes('/people?include_deleted=true')) return json([{ person_id: personId, person_code: personId, person_name: 'Person', scan_code: personId, email_masked: 'p***n@example.local', is_active: false }]);
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    vi.stubGlobal('fetch', fetchMock);
    render(<PeoplePage />);
    fireEvent.click(await screen.findByRole('button', { name: '再開' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining(`/people/${personId}/reactivate`),
      expect.objectContaining({ method: 'POST' }),
    ));
  });

  it('shows a person deletion countdown with restore immediately to its right', async () => {
    const purgeAfter = new Date(Date.now() + 14 * 86_400_000).toISOString();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/auth/me')) return json({ user: { role: 'operator' } });
      if (url.endsWith('/api/locations')) return json([{ location_id: locationId, location_code: 'A1B2C3D4', location_name: 'Tokyo', type: 'location', is_active: true }]);
      if (url.endsWith(`/people/${personId}/restore`) && init?.method === 'POST') return json({ deletion_status: null });
      if (url.includes('/people?include_deleted=true')) {
        return json([{
          person_id: personId,
          person_code: personId,
          person_name: 'Person',
          scan_code: personId,
          email_masked: 'p***n@example.local',
          is_active: false,
          deletion_status: 'scheduled',
          purge_after: purgeAfter,
        }]);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<PeoplePage />);

    const restore = await screen.findByRole('button', { name: '復元' });
    expect(restore.previousElementSibling?.textContent).toContain('完全削除まであと14日');
    expect(screen.getByText('削除予定（残り14日）')).not.toBeNull();
    fireEvent.click(restore);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining(`/people/${personId}/restore`),
      expect.objectContaining({ method: 'POST' }),
    ));
  });

  it('uses ceiling day boundaries for the deletion countdown', () => {
    const now = Date.parse('2026-07-28T00:00:00.000Z');
    expect(deletionDaysRemaining('2026-08-11T00:00:00.000Z', now)).toBe(14);
    expect(deletionDaysRemaining('2026-07-28T00:00:00.001Z', now)).toBe(1);
    expect(deletionDaysRemaining('2026-07-28T00:00:00.000Z', now)).toBe(0);
  });

  it('shows a location deletion countdown and restores through the dedicated endpoint', async () => {
    const purgeAfter = new Date(Date.now() + 13 * 86_400_000).toISOString();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/auth/me')) return json({ user: { role: 'tenant_manager' } });
      if (url.endsWith('/api/locations/A1B2C3D4/restore') && init?.method === 'POST') {
        return json({ deletion_status: null });
      }
      if (url.endsWith('/api/locations?include_deleted=true')) {
        return json([{
          location_id: 'A1B2C3D4',
          location_code: 'A1B2C3D4',
          location_name: 'Tokyo',
          type: 'location',
          is_active: false,
          deletion_status: 'scheduled',
          purge_after: purgeAfter,
        }]);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<LocationsPage />);

    const restore = await screen.findByRole('button', { name: '復元' });
    expect(restore.previousElementSibling?.textContent).toContain('完全削除まであと13日');
    fireEvent.click(restore);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/api/locations/A1B2C3D4/restore'),
      expect.objectContaining({ method: 'POST' }),
    ));
  });
});

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}
