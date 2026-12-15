export type ApiClientConfig = {
  baseUrl?: string;
};

export type LoginRequest = {
  tenant_code: string;
  identifier: string;
  password: string;
};

export type LoginResponse = {
  expires_in: number;
  user: {
    user_id: string;
    tenant_code: string;
    tenant_name?: string;
    username: string | null;
    email: string | null;
    role: string;
    must_change_password?: boolean;
  };
};

export type LicenseCheck = {
  status: 'trial' | 'active' | 'expired' | 'suspended' | string;
  can_send: boolean;
  plan?: string;
  end_at?: string;
  expired_at?: string;
  grace_period?: null | string;
};

export type LocationItem = {
  location_id: string;
  location_code: string;
  location_name: string;
  type: string;
  is_active: boolean;
  deletion_status?: 'scheduled' | null;
  deleted_at?: string | null;
  purge_after?: string | null;
};

export type PersonMapping = {
  person_id: string;
  person_code: string;
  person_name: string;
  scan_code: string;
  email_masked: string;
  is_active: boolean;
  deletion_status?: 'scheduled' | null;
  deleted_at?: string | null;
  purge_after?: string | null;
};

export type PersonMappingDetail = PersonMapping & { location_id: string; email: string };
export type PersonMappingInput = {
  person_name: string;
  email: string;
  status?: 'active' | 'inactive';
};
export type LocationInput = {
  location_name: string;
};
export type AuditLogItem = {
  audit_log_id: string;
  actor_user_id: string | null;
  action: string;
  resource_type: string;
  resource_id: string;
  result: string;
  metadata: unknown;
  created_at: string;
};
export type AuditLogResponse = { items: AuditLogItem[]; next_cursor: string | null };

export type BulkPerson = { id: string; name: string };
export type BulkRecipient = BulkPerson & (
  { eligibility: 'eligible'; selection_key: string } | { eligibility: 'invalid_address' | 'opted_out' | 'unavailable' }
);
export type BulkLocation<P = BulkRecipient> = { id: string; name: string; people: P[] };
export type BulkRecordPerson = BulkPerson & { email_masked: string; shared: boolean };
export type BulkMailContent = { subject: string; body: string };
export type BulkMailPreview = BulkMailContent & {
  preview_id: string;
  selection_keys: string[];
  locations: { id: string; name: string; count: number }[];
  person_count: number;
  address_count: number;
};
export type BulkRecords = {
  records: { id: string; created_at: string; can_stop: boolean }[];
  next_cursor: string | null;
};

type SameActionWarning = {
  previous_scan_event_id: string | null;
  previous_adjustment_id?: string;
  previous_received_at: string;
};

export type ScanEventResponse = {
  scan_event_id: string;
  mail_job_id: string;
  mail_subject: string;
  person_code: string;
  action: 'entry' | 'exit';
  action_source: ScanActionSource;
  status: MailJobStatus;
  effective_status: 'active' | 'canceled';
  mail_status: MailJobStatus;
  can_cancel: boolean;
  cancel_until: string | null;
  server_time: string;
  canceled_at: string | null;
  retry_count: number;
  scheduled_at: string | null;
  error_message: string | null;
  deduplicated: boolean;
  same_action_warning: SameActionWarning | null;
};

export type MailJobStatus =
  | 'waiting'
  | 'queued'
  | 'processing'
  | 'sent'
  | 'failed'
  | 'canceled'
  | 'delivery_unknown';
export type ScanAction = 'entry' | 'exit' | 'unknown';
export type ScanActionSource =
  | 'person_action_code'
  | 'manual_adjustment'
  | 'legacy_unknown';

export type ScanHistoryItem = {
  scan_event_id: string;
  location_id: string | null;
  location_name: string | null;
  person_code: string | null;
  person_name: string | null;
  scan_code: string;
  scan_type: string;
  same_action_warning: SameActionWarning | null;
  action: ScanAction;
  /** Current effective action. Canceled scans return null. */
  effective_action: ScanAction | null;
  adjustment_kind?: 'replace_action' | null;
  action_source: ScanActionSource;
  received_at: string;
  status: MailJobStatus;
  effective_status: 'active' | 'canceled';
  mail_status: MailJobStatus;
  can_cancel: boolean;
  cancel_until: string | null;
  server_time: string;
  canceled_at: string | null;
  mail_job: null | {
    mail_job_id: string;
    status: string;
    action: ScanAction;
    sent_at: string | null;
    error_message: string | null;
  };
};

export type ScanHistoryResponse = {
  items: ScanHistoryItem[];
  next_cursor: string | null;
};

export type ScanHistoryQuery = {
  action?: Exclude<ScanAction, 'unknown'>;
  cursor?: string | null;
  status?: MailJobStatus;
  createdFrom?: string;
  createdTo?: string;
};

export type ScanAdjustmentEvidence = { reason: string; actor_user_id: string; recorded_at: string };

export type ScanHistoryDetail = ScanHistoryItem & {
  adjustment_version?: number;
  adjustment?: (ScanAdjustmentEvidence & { adjustment_id: string }) | null;
};

export type MissingScanItem = {
  adjustment_id: string;
  kind: 'insert_missing_action';
  action_source: 'manual_adjustment';
  effective_action: 'entry' | 'exit';
  occurred_at: string;
  location_id: string;
  person_name: string;
};

export type MissingScanDetail = MissingScanItem & Partial<ScanAdjustmentEvidence>;
export type MissingScanQuery = { occurredFrom?: string; occurredBefore?: string; cursor?: string | null };
export type ScanAdjustmentInput = {
  location_id: string;
  person_code: string;
  action: 'entry' | 'exit';
  reason: string;
};

export type CancelScanEventResponse = {
  scan_event_id: string;
  mail_job_id: string;
  effective_status: 'canceled';
  mail_status: 'canceled';
  canceled_at: string;
  server_time: string;
};

export type SendMailJobResponse = {
  mail_job_id: string;
  status: Extract<MailJobStatus, 'sent' | 'failed'>;
  provider_result: {
    provider: string;
    success: boolean;
    provider_message_id?: string;
    error_message?: string;
  };
};

export type MeResponse = { user: LoginResponse['user'] };

export type PlatformAdminSummary = {
  platform_admin_id: string;
  email_masked: string;
  identity_version: number;
  session_id: string;
};

export type PlatformTenantSummary = {
  tenant_code: string;
  name: string;
  status: string;
  deleted_at?: string | null;
  purge_after?: string | null;
  created_at: string;
  platform_version: number;
  location_limit: number;
  location_count: number;
  subscription: null | {
    plan: string;
    status: 'trial' | 'active' | 'expired' | 'suspended' | string;
    start_at: string;
    end_at: string;
    version: number;
  };
  manager: null | { email_masked: string | null; status: string };
  recent_platform_operation: null | {
    audit_id: string;
    action: string;
    created_at: string;
    result: string;
  };
};

export type PlatformEnvironment = {
  environment: 'production' | 'staging' | 'unavailable';
  deletion_enabled: boolean;
};

export type PlatformAuditItem = {
  audit_id: string;
  platform_admin_id: string | null;
  target_tenant_id: string | null;
  target_tenant: null | { tenant_code: string; name: string; status: string };
  action: string;
  resource_type: string;
  resource_id: string;
  result: string;
  metadata: Record<string, unknown>;
  created_at: string;
};
export type PlatformAuditResponse = { items: PlatformAuditItem[]; next_cursor: string | null };

export type PlatformTenantDeleteResult = {
  tenant_code: string;
  status: 'pending_delete' | 'deleted';
  deleted_at: string | null;
  purge_after: string | null;
  idempotency_replayed: boolean;
};

export type CreatePlatformTenantInput = {
  name: string;
  manager_email: string;
  subscription_status: 'trial' | 'active';
  start_at: string;
  end_at: string;
  location_limit: number;
};

export type CreatedPlatformTenant = PlatformTenantSummary & {
  temporary_password: string;
  idempotency_replayed: boolean;
};

export type ManagedOperator = {
  user_id: string;
  username: string;
  email: string | null;
  role: 'operator';
  status: 'active' | 'inactive' | string;
  last_login_at: string | null;
  created_at: string;
  updated_at: string;
};

export type OperatorLocationAssignments = {
  operator_id: string;
  locations: LocationItem[];
};

export type CreateOperatorInput = {
  username: string;
  email?: string | null;
  password: string;
  role: 'operator';
};

export type UpdateOperatorInput = {
  username?: string;
  email?: string | null;
  status?: 'active' | 'inactive';
  role?: 'operator';
};

type RequestOptions = {
  cache?: RequestCache;
  token?: string;
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  retry?: boolean;
  headers?: Record<string, string>;
};

export class ApiError extends Error {
  status: number;
  code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

const networkError = 'サーバーに接続できません。通信環境を確認して、もう一度お試しください。';

export class ApiNetworkError extends ApiError {
  constructor() {
    super(networkError, 0, 'NETWORK_ERROR');
    this.name = 'ApiNetworkError';
  }
}

function normalizeBaseUrl(baseUrl: string) {
  return baseUrl.replace(/\/$/, '');
}

// Only display messages selected by code. Server text may include private data.
export function apiErrorLabel(status: number, code?: string) {
  switch (code) {
    case 'LOGIN_FAILED': return 'ログインできませんでした。テナントコードとログイン情報を確認してください。';
    case 'LOGIN_RATE_LIMITED': return 'ログインの試行回数が上限に達しました。しばらくしてからお試しください。';
    case 'PASSWORD_CHANGE_REQUIRED': return '初期パスワードを変更してください。';
    case 'ROLE_FORBIDDEN': return 'この操作を行う権限がありません。';
    case 'SUBSCRIPTION_NOT_FOUND': return '契約情報を確認できませんでした。';
    case 'SUBSCRIPTION_NOT_SENDABLE': return '現在の契約状況ではスキャンとメール送信はできません。';
    case 'LOCATION_INACTIVE': return 'この拠点は現在、利用停止中です。';
    case 'LOCATION_NOT_FOUND': return 'この拠点にはアクセスできません。';
    case 'ACTION_CODE_INVALID': return '入退室コードが正しくありません。最新の入室コードまたは退室コードを使用してください。';
    case 'SCAN_CODE_NOT_MAPPED': return 'この拠点では利用できないコードです。拠点と入退室コードを確認してください。';
    case 'SCAN_ACTION_CONFLICT': return '今回は記録されませんでした。直前の10秒間に、同じ利用者の入退室が逆の区分で記録されています。履歴で入室・退室の区分をご確認ください。';
    case 'SCAN_EVENT_NOT_FOUND': return 'このスキャン記録は閲覧できません。';
    case 'IDEMPOTENCY_KEY_CONFLICT': return '前回の登録内容と異なります。履歴を確認してください。';
    case 'INVALID_CURSOR': return '履歴を更新してから、もう一度お試しください。';
    case 'INVALID_HISTORY_RANGE': return '履歴の検索期間を確認してください。';
  }
  switch (status) {
    case 0: return networkError;
    case 400: return '入力内容を確認してください。';
    case 401: return 'ログインの有効期限が切れました。もう一度ログインしてください。';
    case 403: return 'この操作を行う権限がありません。';
    case 404: return '指定されたデータを参照できません。';
    case 429: return '操作が集中しています。しばらくしてからお試しください。';
    default: return '処理に失敗しました。しばらくしてからもう一度お試しください。';
  }
}

export function isSendAllowed(license: LicenseCheck | null) {
  return license?.can_send === true;
}

export function mailStatusLabel(status: MailJobStatus) {
  const labels: Record<MailJobStatus, string> = {
    waiting: '送信待ち',
    queued: '送信処理待ち',
    processing: '送信中',
    sent: '送信済み',
    failed: '送信失敗',
    canceled: 'キャンセル済み',
    delivery_unknown: '送信結果不明',
  };

  return Object.hasOwn(labels, status) ? labels[status] : '状態不明';
}

export function scanActionLabel(action: ScanAction) {
  return action === 'entry' ? '入室' : action === 'exit' ? '退室' : '区分不明';
}

export function scanActionSourceLabel(source: ScanActionSource) {
  switch (source) {
    case 'person_action_code': return '入退室コードのスキャン';
    case 'manual_adjustment': return '入退室区分の訂正・手動登録';
    default: return '記録方法不明';
  }
}

export function createScanEventBody(locationId: string, scanCode: string) {
  return {
    location_id: locationId,
    scan_code: scanCode,
  };
}

export function createApiClient(config: ApiClientConfig = {}) {
  const baseUrl = normalizeBaseUrl(
    config.baseUrl ?? process.env.NEXT_PUBLIC_API_BASE_URL ?? 'http://localhost:3001',
  );

  async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...options.headers,
    };

    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    let response: Response;
    try {
      response = await fetch(`${baseUrl}${path}`, {
        method: options.method ?? 'GET',
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        credentials: 'include',
        cache: options.cache,
      });
    } catch {
      throw new ApiNetworkError();
    }

    if (
      response.status === 401 &&
      options.retry !== false &&
      path !== '/api/auth/login' &&
      path !== '/api/auth/refresh' &&
      path !== '/api/auth/logout'
    ) {
      const refreshed = await fetch(`${baseUrl}/api/auth/refresh`, {
        method: 'POST',
        headers: { Accept: 'application/json' },
        credentials: 'include',
      });
      if (refreshed.ok) return request<T>(path, { ...options, retry: false });
    }

    const contentType = response.headers.get('content-type') ?? '';
    const payload = contentType.includes('application/json') ? await response.json() : null;

    if (!response.ok) {
      const record = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null;
      const code = typeof record?.code === 'string' ? record.code : undefined;
      throw new ApiError(apiErrorLabel(response.status, code), response.status, code);
    }

    return payload as T;
  }

  async function download(
    path: string,
    filename: string,
    checkForEmpty = false,
  ): Promise<'empty' | 'downloaded'> {
    let response = await fetch(`${baseUrl}${path}`, { credentials: 'include' });
    if (response.status === 401) {
      const refreshed = await fetch(`${baseUrl}/api/auth/refresh`, { method: 'POST', credentials: 'include' });
      if (refreshed.ok) response = await fetch(`${baseUrl}${path}`, { credentials: 'include' });
    }
    if (!response.ok) throw new ApiError('CSVを出力できませんでした。', response.status);
    const blob = await response.blob();
    // The workspace CSVs have a fixed, single-line header followed by data rows.
    const empty = checkForEmpty && !(await blob.text()).trimEnd().includes('\n');
    const url = URL.createObjectURL(blob);
    try {
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      anchor.click();
    } finally {
      URL.revokeObjectURL(url);
    }
    return empty ? 'empty' : 'downloaded';
  }

  return {
    baseUrl,
    login: (body: LoginRequest) =>
      request<LoginResponse>('/api/auth/login', {
        method: 'POST',
        body,
      }),
    getLicense: (token: string) => request<LicenseCheck>('/api/license/check', { token, cache: 'no-store' }),
    getLocations: (token: string, includeDeleted = false) =>
      request<LocationItem[]>(
        `/api/locations${includeDeleted ? '?include_deleted=true' : ''}`,
        { token },
      ),
    getPeople: (token: string, locationId: string, includeDeleted = false) =>
      request<PersonMapping[]>(
        `/api/locations/${encodeURIComponent(locationId)}/people${includeDeleted ? '?include_deleted=true' : ''}`,
        { token, cache: 'no-store' },
      ),
    getPerson: (locationId: string, personId: string) =>
      request<PersonMappingDetail>(`/api/locations/${encodeURIComponent(locationId)}/people/${encodeURIComponent(personId)}`),
    createPerson: (locationId: string, body: PersonMappingInput) =>
      request<PersonMappingDetail>(`/api/locations/${encodeURIComponent(locationId)}/people`, { method: 'POST', body }),
    updatePerson: (locationId: string, personId: string, body: Partial<PersonMappingInput>) =>
      request<PersonMappingDetail>(`/api/locations/${encodeURIComponent(locationId)}/people/${encodeURIComponent(personId)}`, { method: 'PATCH', body }),
    deactivatePerson: (locationId: string, personId: string) =>
      request<PersonMappingDetail>(`/api/locations/${encodeURIComponent(locationId)}/people/${encodeURIComponent(personId)}`, { method: 'DELETE' }),
    reactivatePerson: (locationId: string, personId: string) =>
      request<PersonMappingDetail>(`/api/locations/${encodeURIComponent(locationId)}/people/${encodeURIComponent(personId)}/reactivate`, { method: 'POST' }),
    schedulePersonDeletion: (locationId: string, personId: string) =>
      request<PersonMappingDetail>(`/api/locations/${encodeURIComponent(locationId)}/people/${encodeURIComponent(personId)}/delete`, { method: 'POST' }),
    restorePerson: (locationId: string, personId: string) =>
      request<PersonMappingDetail>(`/api/locations/${encodeURIComponent(locationId)}/people/${encodeURIComponent(personId)}/restore`, { method: 'POST' }),
    createLocation: (body: LocationInput) => request<LocationItem>('/api/locations', { method: 'POST', body }),
    updateLocation: (locationId: string, body: Partial<LocationInput>) =>
      request<LocationItem>(`/api/locations/${encodeURIComponent(locationId)}`, { method: 'PATCH', body }),
    deactivateLocation: (locationId: string) =>
      request<LocationItem>(`/api/locations/${encodeURIComponent(locationId)}`, { method: 'DELETE' }),
    reactivateLocation: (locationId: string) =>
      request<LocationItem>(`/api/locations/${encodeURIComponent(locationId)}/reactivate`, { method: 'POST' }),
    scheduleLocationDeletion: (locationId: string) =>
      request<LocationItem>(`/api/locations/${encodeURIComponent(locationId)}/delete`, { method: 'POST' }),
    restoreLocation: (locationId: string) =>
      request<LocationItem>(`/api/locations/${encodeURIComponent(locationId)}/restore`, { method: 'POST' }),
    getAuditLogs: (params = '') => request<AuditLogResponse>(`/api/audit-logs${params ? `?${params}` : ''}`),
    exportAuditLogs: (params: string) => download(`/api/audit-logs/export?${params}`, 'audit-logs.csv'),
    exportScanEvents: (params: string) => download(`/api/scan-events/export?${params}`, 'scan-events.csv', true),
    exportMailJobs: (params: string) => download(`/api/mail-jobs/export?${params}`, 'mail-jobs.csv', true),
    createScanEvent: (
      token: string,
      locationId: string,
      scanCode: string,
      idempotencyKey = crypto.randomUUID(),
    ) =>
      request<ScanEventResponse>('/api/scan-events', {
        method: 'POST',
        token,
        body: createScanEventBody(locationId, scanCode),
        headers: { 'Idempotency-Key': idempotencyKey },
      }),
    cancelScanEvent: (token: string, scanEventId: string) =>
      request<CancelScanEventResponse>(
        `/api/scan-events/${encodeURIComponent(scanEventId)}/cancel`,
        { token, method: 'POST' },
      ),
    refresh: () => request<LoginResponse>('/api/auth/refresh', { method: 'POST', retry: false }),
    logout: () => request<{ status: string }>('/api/auth/logout', { method: 'POST', retry: false }),
    getMe: () => request<MeResponse>('/api/auth/me', { cache: 'no-store' }),
    getBulkMailAvailability: () => request<{ available: boolean }>('/api/bulk-mail/availability', { cache: 'no-store', retry: false }),
    getBulkRecipients: () => request<{ locations: BulkLocation[] }>(
      '/api/bulk-mail/recipients', { cache: 'no-store' }),
    previewBulkMail: (body: BulkMailContent & { person_ids: string[] }) =>
      request<BulkMailPreview>('/api/bulk-mail/preview', { method: 'POST', body }),
    confirmBulkMail: (previewId: string) =>
      request<{ id: string }>('/api/bulk-mail/confirm', {
        method: 'POST', body: { preview_id: previewId },
      }),
    stopBulkMail: (id: string) =>
      request<{ id: string }>(`/api/bulk-mail/records/${encodeURIComponent(id)}/stop`, { method: 'POST' }),
    getBulkRecords: (cursor?: string) =>
      request<BulkRecords>(`/api/bulk-mail/records${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`, { cache: 'no-store' }),
    getBulkRecordRecipients: (id: string) =>
      request<{ locations: BulkLocation<BulkRecordPerson>[] }>(`/api/bulk-mail/records/${encodeURIComponent(id)}/recipients`, { cache: 'no-store' }),
    getBulkRecordContent: (id: string) =>
      request<BulkMailContent>(`/api/bulk-mail/records/${encodeURIComponent(id)}/content`, { cache: 'no-store' }),
    changeInitialPassword: (newPassword: string) =>
      request<{ status: string; reauthentication_required: boolean }>(
        '/api/auth/change-initial-password',
        { method: 'POST', body: { new_password: newPassword } },
      ),
    getUsers: () => request<ManagedOperator[]>('/api/users'),
    createUser: (body: CreateOperatorInput) =>
      request<ManagedOperator>('/api/users', { method: 'POST', body }),
    updateUser: (userId: string, body: UpdateOperatorInput) =>
      request<ManagedOperator>(`/api/users/${encodeURIComponent(userId)}`, { method: 'PATCH', body }),
    getUserLocationAssignments: (userId: string) =>
      request<OperatorLocationAssignments>(
        `/api/users/${encodeURIComponent(userId)}/location-assignments`,
      ),
    setUserLocationAssignments: (userId: string, locationIds: string[]) =>
      request<OperatorLocationAssignments>(
        `/api/users/${encodeURIComponent(userId)}/location-assignments`,
        { method: 'PUT', body: { location_ids: locationIds } },
      ),
    resetUserPassword: (userId: string, newPassword: string) =>
      request<{ user_id: string; status: string }>(
        `/api/users/${encodeURIComponent(userId)}/password`,
        { method: 'POST', body: { new_password: newPassword } },
      ),
    getScanHistory: (token: string, locationId: string, query: ScanHistoryQuery = {}) => {
      const params = new URLSearchParams({ location_id: locationId, limit: '25' });
      if (query.cursor) params.set('cursor', query.cursor);
      if (query.status) params.set('status', query.status);
      if (query.action) params.set('action', query.action);
      if (query.createdFrom) params.set('created_from', query.createdFrom);
      if (query.createdTo) params.set('created_to', query.createdTo);
      return request<ScanHistoryResponse>(`/api/scan-events?${params.toString()}`, { token, cache: 'no-store' });
    },
    getScanHistoryDetail: (token: string, eventId: string) =>
      request<ScanHistoryDetail>(`/api/scan-events/${encodeURIComponent(eventId)}`, { token, cache: 'no-store' }),
    replaceScanAction: (token: string, eventId: string, body: ScanAdjustmentInput & { expected_version: number }, key: string) =>
      request<{ adjustment_id: string }>(`/api/scan-events/${encodeURIComponent(eventId)}/adjustments`, {
        token, method: 'POST', body, headers: { 'Idempotency-Key': key },
      }),
    getMissingScans: (token: string, locationId: string, query: MissingScanQuery) => {
      const params = new URLSearchParams({ location_id: locationId, limit: '25' });
      if (query.occurredFrom) params.set('occurred_from', query.occurredFrom);
      if (query.occurredBefore) params.set('occurred_before', query.occurredBefore);
      if (query.cursor) params.set('cursor', query.cursor);
      return request<{ items: MissingScanItem[]; next_cursor: string | null }>(`/api/scan-adjustments/missing?${params}`, { token, cache: 'no-store' });
    },
    getMissingScanDetail: (token: string, adjustmentId: string) =>
      request<MissingScanDetail>(`/api/scan-adjustments/missing/${encodeURIComponent(adjustmentId)}`, { token, cache: 'no-store' }),
    insertMissingScan: (token: string, body: ScanAdjustmentInput & { occurred_at: string }, key: string) =>
      request<{ adjustment_id: string }>('/api/scan-adjustments/missing', {
        token, method: 'POST', body, headers: { 'Idempotency-Key': key },
      }),
  };
}

export type PlatformManual = {
  sections: Array<{ title: string; items: string[]; caution?: string }>;
};

export function createPlatformApiClient(config: ApiClientConfig = {}) {
  const baseUrl = normalizeBaseUrl(
    config.baseUrl ??
      process.env.NEXT_PUBLIC_API_BASE_URL ??
      'http://localhost:3001',
  );

  async function request<T>(
    path: string,
    options: Omit<RequestOptions, 'token'> = {},
  ): Promise<T> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...options.headers,
    };
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    let response: Response;
    try {
      response = await fetch(`${baseUrl}${path}`, {
        method: options.method ?? 'GET',
        headers,
        body:
          options.body === undefined ? undefined : JSON.stringify(options.body),
        credentials: 'include',
        cache: options.cache,
      });
    } catch {
      throw new ApiNetworkError();
    }
    if (
      response.status === 401 &&
      options.retry !== false &&
      !path.startsWith('/api/platform/auth/')
    ) {
      const refreshed = await fetch(`${baseUrl}/api/platform/auth/refresh`, {
        method: 'POST',
        headers: { Accept: 'application/json' },
        credentials: 'include',
      });
      if (refreshed.ok) {
        return request<T>(path, { ...options, retry: false });
      }
    }
    const contentType = response.headers.get('content-type') ?? '';
    const payload = contentType.includes('application/json')
      ? await response.json()
      : null;
    if (!response.ok) {
      const record =
        payload && typeof payload === 'object'
          ? (payload as Record<string, unknown>)
          : null;
      const code = typeof record?.code === 'string' ? record.code : undefined;
      throw new ApiError(apiErrorLabel(response.status, code), response.status, code);
    }
    return payload as T;
  }

  return {
    baseUrl,
    login: (email: string, password: string) =>
      request<{ expires_in: number; admin: PlatformAdminSummary }>(
        '/api/platform/auth/login',
        { method: 'POST', body: { email, password }, retry: false },
      ),
    refresh: () =>
      request<{ expires_in: number; admin: PlatformAdminSummary }>(
        '/api/platform/auth/refresh',
        { method: 'POST', retry: false },
      ),
    logout: () =>
      request<{ status: string }>('/api/platform/auth/logout', {
        method: 'POST',
        retry: false,
      }),
    getMe: () =>
      request<{ admin: PlatformAdminSummary }>('/api/platform/auth/me'),
    getManual: () =>
      request<PlatformManual>('/api/platform/auth/manual', { cache: 'no-store' }),
    getMailMode: () =>
      request<{ mode: 'mock' | 'oci_email_delivery_https' }>(
        '/api/platform/auth/mail-mode',
      ),
    getEnvironment: () =>
      request<PlatformEnvironment>('/api/platform/auth/environment'),
    getTenants: () =>
      request<PlatformTenantSummary[]>('/api/platform/tenants'),
    getPlatformAudits: (params: URLSearchParams) =>
      request<PlatformAuditResponse>(`/api/platform/audit-logs?${params.toString()}`),
    getTenant: (tenantCode: string) =>
      request<PlatformTenantSummary>(
        `/api/platform/tenants/${encodeURIComponent(tenantCode)}`,
      ),
    createTenant: (
      body: CreatePlatformTenantInput,
      idempotencyKey: string,
    ) =>
      request<CreatedPlatformTenant>('/api/platform/tenants', {
        method: 'POST',
        body,
        headers: {
          'Idempotency-Key': idempotencyKey,
          'X-Request-Id': crypto.randomUUID(),
        },
      }),
    updateSubscription: (
      tenantCode: string,
      body: {
        status: 'trial' | 'active' | 'expired' | 'suspended';
        start_at: string;
        end_at: string;
        version: number;
      },
    ) =>
      request<PlatformTenantSummary>(
        `/api/platform/tenants/${encodeURIComponent(tenantCode)}/subscription`,
        {
          method: 'PATCH',
          body,
          headers: { 'X-Request-Id': crypto.randomUUID() },
        },
      ),
    updateLocationLimit: (
      tenantCode: string,
      locationLimit: number,
      version: number,
    ) =>
      request<PlatformTenantSummary>(
        `/api/platform/tenants/${encodeURIComponent(tenantCode)}/location-limit`,
        {
          method: 'PATCH',
          body: { location_limit: locationLimit, version },
          headers: { 'X-Request-Id': crypto.randomUUID() },
        },
      ),
    deleteTenant: (tenantCode: string, password: string) =>
      request<PlatformTenantDeleteResult>(
        `/api/platform/tenants/${encodeURIComponent(tenantCode)}/delete`,
        { method: 'POST', body: { password },
          headers: { 'X-Request-Id': crypto.randomUUID() } },
      ),
    restoreTenant: (tenantCode: string) =>
      request<PlatformTenantSummary>(
        `/api/platform/tenants/${encodeURIComponent(tenantCode)}/restore`,
        { method: 'POST', body: {},
          headers: { 'X-Request-Id': crypto.randomUUID() } },
      ),
  };
}
