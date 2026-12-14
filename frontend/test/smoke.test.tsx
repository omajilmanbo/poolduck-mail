import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ApiNetworkError,
  createApiClient,
  createPlatformApiClient,
  createScanEventBody,
  isSendAllowed,
  mailStatusLabel,
  scanActionLabel,
} from '../src/api/client';

describe('frontend API client', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('creates API client with default backend URL', () => {
    const client = createApiClient();

    expect(client.baseUrl).toBe('http://localhost:3001');
  });

  it('uses same-origin API routes for both Staging clients', async () => {
    vi.stubEnv('NEXT_PUBLIC_API_BASE_URL', '/');
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response('{}', { headers: { 'content-type': 'application/json' } }),
    );
    try {
      await createApiClient().login({
        tenant_code: 'tenant', identifier: 'operator', password: 'password',
      });
      await createPlatformApiClient().login('admin@example.local', 'password');
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
        '/api/auth/login', '/api/platform/auth/login',
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('posts scan events without tenant_id or custom mail body fields', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          scan_event_id: 'scan-1',
          mail_job_id: 'mail-1',
          mail_subject: 'subject',
          status: 'queued',
        }),
        { headers: { 'content-type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const client = createApiClient({ baseUrl: 'http://api.local/' });
    await client.createScanEvent(
      'token-1',
      'location-1',
      'E01K0ABC10001',
      'scan-test-key-123',
    );

    expect(fetchMock).toHaveBeenCalledWith(
      'http://api.local/api/scan-events',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify(
          createScanEventBody(
            'location-1',
            'E01K0ABC10001',
          ),
        ),
        headers: expect.objectContaining({
          'Idempotency-Key': 'scan-test-key-123',
        }),
      }),
    );

    const [, request] = fetchMock.mock.calls[0];
    const body = JSON.parse(request.body as string) as Record<string, unknown>;
    expect(body).toEqual({
      location_id: 'location-1',
      scan_code: 'E01K0ABC10001',
    });
    expect(body).not.toHaveProperty('tenant_id');
    expect(body).not.toHaveProperty('custom_message');
    expect(body).not.toHaveProperty('custom_text');
    expect(body).not.toHaveProperty('mail_body');
  });

  it('cancels by scan event id without client-supplied tenant, location, actor or deadline', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          scan_event_id: 'scan-1',
          mail_job_id: 'mail-1',
          effective_status: 'canceled',
          mail_status: 'canceled',
          canceled_at: '2026-08-06T00:00:05.000Z',
          server_time: '2026-08-06T00:00:05.000Z',
        }),
        { headers: { 'content-type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const client = createApiClient({ baseUrl: 'http://api.local/' });
    await client.cancelScanEvent('cookie-session', 'scan-1');

    expect(fetchMock).toHaveBeenCalledWith(
      'http://api.local/api/scan-events/scan-1/cancel',
      expect.objectContaining({ method: 'POST', body: undefined }),
    );
  });

  it.each(['内部错误', ['内部错误'], undefined])('does not expose unrecognized server messages (%j)', async message => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ code: 'UNEXPECTED', message, error: 'internal_error' }),
      { status: 500, headers: { 'content-type': 'application/json' } },
    )));
    await expect(createApiClient().getMe()).rejects.toMatchObject({
      code: 'UNEXPECTED', status: 500, message: '処理に失敗しました。しばらくしてからもう一度お試しください。',
    });
  });

  it('turns login network failures into a clear API connection error', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));

    const client = createApiClient({ baseUrl: 'http://api.local/' });

    await expect(
      client.login({
        tenant_code: '10CA000001',
        identifier: 'local-operator',
        password: 'PoolduckLocal123!',
      }),
    ).rejects.toMatchObject({
      name: 'ApiNetworkError',
      status: 0,
      code: 'NETWORK_ERROR',
      message: expect.stringContaining('サーバーに接続できません'),
    });

    await expect(
      client.login({
        tenant_code: '10CA000001',
        identifier: 'local-operator',
        password: 'PoolduckLocal123!',
      }),
    ).rejects.toBeInstanceOf(ApiNetworkError);
  });
});

describe('workspace helpers', () => {
  it('disables sending when subscription cannot send', () => {
    expect(
      isSendAllowed({
        status: 'expired',
        plan: 'mvp',
        end_at: '2026-01-01T00:00:00.000Z',
        expired_at: '2026-01-01T00:00:00.000Z',
        grace_period: null,
        can_send: false,
      }),
    ).toBe(false);
  });

  it('uses MVP status labels for mail jobs', () => {
    expect(mailStatusLabel('waiting')).toBe('送信待ち');
    expect(mailStatusLabel('queued')).toBe('送信処理待ち');
    expect(mailStatusLabel('processing')).toBe('送信中');
    expect(mailStatusLabel('sent')).toBe('送信済み');
    expect(mailStatusLabel('failed')).toBe('送信失敗');
    expect(mailStatusLabel('canceled')).toBe('キャンセル済み');
    expect(mailStatusLabel('delivery_unknown')).toBe('送信結果不明');
  });

  it('uses explicit labels for persisted scan actions', () => {
    expect(scanActionLabel('entry')).toBe('入室');
    expect(scanActionLabel('exit')).toBe('退室');
    expect(scanActionLabel('unknown')).toBe('区分不明');
  });
});
