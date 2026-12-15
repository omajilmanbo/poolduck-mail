'use client';

import { FormEvent, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ApiError,
  apiErrorLabel,
  scanActionSourceLabel,
  LicenseCheck,
  LocationItem,
  MailJobStatus,
  PersonMapping,
  ScanAction,
  ScanActionSource,
  ScanHistoryItem,
  ScanHistoryQuery,
  createApiClient,
  isSendAllowed,
  mailStatusLabel,
  scanActionLabel,
} from '../src/api/client';
import { DeviceScanDetail } from './DeviceScanDetail';
import { MissingScanHistory } from './MissingScanHistory';
import { AdjustmentAttempts, historyButtonClass } from './ScanAdjustmentControls';

const HISTORY_POLL_INTERVAL_MS = 2_000;
const HISTORY_MAX_POLL_ATTEMPTS = 10;
const HISTORY_PAGE_SIZE = 25;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_EXPORT_DAYS = 30;
const MAX_EXPORT_DAYS = 31;

type HistoryFilters = Pick<ScanHistoryQuery, 'action' | 'status' | 'createdFrom' | 'createdTo'>;
type LocationReview = { status: 'checking' | 'denied' | 'unavailable' | 'verified' };

function dateBoundary(value: string, endOfDay: boolean) {
  if (!value) return undefined;
  return new Date(`${value}T${endOfDay ? '23:59:59.999' : '00:00:00'}`).toISOString();
}

function getExportDateError({ createdFrom, createdTo }: HistoryFilters) {
  if (!createdFrom && !createdTo) return '';
  if (!createdFrom || !createdTo) return 'CSVを出力するには開始日と終了日の両方を指定してください。';
  if (Date.parse(createdTo) - Date.parse(createdFrom) > MAX_EXPORT_DAYS * DAY_MS) {
    return 'CSVの出力期間は31日以内にしてください。';
  }
  return '';
}

type UserSummary = {
  tenant_name?: string;
  username: string | null;
  email: string | null;
  role: string;
};

type LocationScope = { token: string; user: UserSummary | null; selectedLocationId: string; locationReview?: LocationReview };

function sameLocationAuthorization(active: LocationScope | null, request: LocationScope | null) {
  return active !== null && request !== null && active.user === request.user && active.token === request.token &&
    active.selectedLocationId === request.selectedLocationId && active.locationReview === request.locationReview;
}

type ScanRecord = {
  scanEventId: string;
  mailJobId: string | null;
  status: MailJobStatus;
  scanCode: string;
  action: ScanAction;
  effectiveAction: ScanAction | null;
  adjusted: boolean;
  actionSource: ScanActionSource;
  sameActionWarning: ScanHistoryItem['same_action_warning'];
  personName: string;
  receivedAt: string;
  failureMessage?: string;
  canCancel: boolean;
  cancelUntil: string | null;
  canceledAt: string | null;
  effectiveStatus: 'active' | 'canceled';
  serverOffsetMs: number;
};

type DeviceHistory = { locationId: string; records: ScanRecord[]; cancelCandidates: ScanRecord[]; receipt: ScanRecord | null };
const emptyDeviceHistory: DeviceHistory = { locationId: '', records: [], cancelCandidates: [], receipt: null };

export function historyItemToRecord(item: ScanHistoryItem): ScanRecord {
  return {
    scanEventId: item.scan_event_id,
    mailJobId: item.mail_job?.mail_job_id ?? null,
    status: item.status,
    scanCode: item.scan_code,
    action: item.action,
    effectiveAction: item.effective_action === undefined
      ? (item.effective_status === 'canceled' || item.status === 'canceled' ? null : item.action)
      : item.effective_action,
    adjusted: item.adjustment_kind === 'replace_action',
    actionSource: item.action_source,
    sameActionWarning: item.same_action_warning,
    personName: item.person_name ?? '-',
    receivedAt: item.received_at,
    failureMessage: mailFailureLabel(item.mail_job?.error_message),
    canCancel: item.can_cancel,
    cancelUntil: item.cancel_until,
    canceledAt: item.canceled_at,
    effectiveStatus: item.effective_status,
    serverOffsetMs: new Date(item.server_time).getTime() - Date.now(),
  };
}

export function shouldPollHistory(records: ScanRecord[], attempts: number) {
  return (
    attempts < HISTORY_MAX_POLL_ATTEMPTS &&
    records.some(
      (record) =>
        record.status === 'waiting' ||
        record.status === 'queued' ||
        record.status === 'processing',
    )
  );
}

export function cancellationSecondsRemaining(
  cancelUntil: string | null,
  serverOffsetMs: number,
  clientNowMs = Date.now(),
) {
  if (!cancelUntil) return 0;
  return Math.max(
    0,
    Math.ceil(
      (new Date(cancelUntil).getTime() - (clientNowMs + serverOffsetMs)) /
        1_000,
    ),
  );
}

function canCancelAt(record: ScanRecord, time: number) {
  return record.status === 'waiting' && record.effectiveStatus === 'active' && record.canCancel &&
    cancellationSecondsRemaining(record.cancelUntil, record.serverOffsetMs, time) > 0;
}

function formatDateTime(value?: string | null) {
  if (!value) {
    return '-';
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return '-';
  }

  return date.toLocaleString('ja-JP', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function getFriendlyError(error: unknown) {
  return error instanceof ApiError ? apiErrorLabel(error.status, error.code) : apiErrorLabel(500);
}

function licenseStatusLabel(status?: string) {
  switch (status) {
    case undefined: return '確認中';
    case 'trial': return 'トライアル中';
    case 'active': return '契約中';
    case 'expired': return '期限切れ';
    case 'suspended': return '利用停止中';
    default: return '状態不明';
  }
}

function repeatedScanHint(action: ScanAction | null) {
  if (action === 'entry') return '退室のスキャン漏れや、コードの取り違えがないかご確認ください。';
  if (action === 'exit') return '入室のスキャン漏れや、コードの取り違えがないかご確認ください。';
  return 'スキャン漏れや、コードの取り違えがないかご確認ください。';
}

// The history API supplies these reasons as text, without a separate error code.
function mailFailureLabel(message?: string | null) {
  const quota = 'メールの送信数または送信頻度が上限に達しました。';
  switch (message) {
    case '邮件服务因配额或频率限制拒绝了本次发送': return quota;
    case '邮件服务因配额或频率限制拒绝了本次发送，等待自动重试': return quota + '自動再試行を待っています。';
    case '邮件服务因配额或频率限制拒绝了本次发送，本次任务已停止重试': return quota + '再試行を終了しました。';
    case '系统未通过邮件服务的发信认证，本次任务不会自动重试': return 'メール送信の認証に失敗しました。自動再試行は行いません。';
    case '邮件服务已停止向该收件地址投递，本次任务不会自动重试': return 'この宛先への配信は停止されています。自動再試行は行いません。';
    case 'Sandbox provider simulated failure': return 'テスト送信に失敗しました。';
    default: return undefined;
  }
}

function HistoryExportButton({ label, locationId, filters, disabled, download }: {
  label: 'スキャン' | 'メール';
  locationId: string;
  filters: HistoryFilters;
  disabled: boolean;
  download: (params: string) => Promise<'empty' | 'downloaded'>;
}) {
  const [status, setStatus] = useState<'idle' | 'exporting' | 'empty' | 'downloaded' | 'failed'>('idle');
  const messages = {
    idle: '',
    exporting: `${label}履歴のCSVを出力しています…`,
    empty: `該当する${label}履歴がないため、CSVには見出しのみが含まれます。`,
    downloaded: `${label}履歴のCSVのダウンロードを開始しました。`,
    failed: `${label}履歴のCSVを出力できませんでした。もう一度お試しください。`,
  };

  async function handleExport() {
    setStatus('exporting');
    try {
      const to = filters.createdTo ?? new Date().toISOString();
      const from = filters.createdFrom ?? new Date(Date.parse(to) - DEFAULT_EXPORT_DAYS * DAY_MS).toISOString();
      const params = new URLSearchParams({
        location_id: locationId,
        created_from: from,
        created_to: to,
      });
      if (filters.action) params.set('action', filters.action);
      if (filters.status) params.set('status', filters.status);
      setStatus(await download(params.toString()));
    } catch {
      setStatus('failed');
    }
  }

  return (
    <div>
      <button
        type="button"
        className="rounded-md border border-slate-300 px-2 py-2 text-xs disabled:cursor-not-allowed disabled:text-slate-400 sm:px-3"
        disabled={disabled || status === 'exporting'}
        onClick={() => void handleExport()}
      >
        {label}履歴をCSV出力
      </button>
      <p role="status" className={`mt-1 text-xs empty:mt-0 ${status === 'failed' ? 'text-red-700' : 'text-slate-600'}`}>
        {messages[status]}
      </p>
    </div>
  );
}

export default function HomePage() {
  const api = useMemo(() => createApiClient(), []);
  const [token, setToken] = useState('');
  const [user, setUser] = useState<UserSummary | null>(null);
  const [bulkMailSession, setBulkMailSession] = useState<UserSummary | null>(null);
  const [tenantCode, setTenantCode] = useState('');
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [loginError, setLoginError] = useState('');
  const [loginFormReady, setLoginFormReady] = useState(false);
  const [loginLoading, setLoginLoading] = useState(false);
  const [license, setLicense] = useState<LicenseCheck | null>(null);
  const [locations, setLocations] = useState<LocationItem[]>([]);
  const [selectedLocationId, setSelectedLocationId] = useState('');
  const [peopleResult, setPeopleResult] = useState<{ locationId: string; items: PersonMapping[] } | null>(null);
  const [scanCode, setScanCode] = useState('');
  const [deviceHistory, setDeviceHistory] = useState(emptyDeviceHistory);
  const [workspaceError, setWorkspaceError] = useState('');
  const [workspaceLoading, setWorkspaceLoading] = useState(false);
  const [scanLoading, setScanLoading] = useState(false);
  const [scanWarning, setScanWarning] = useState<{ id: string; action: ScanAction } | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyTab, setHistoryTab] = useState<'device' | 'manual'>('device');
  const [detailId, setDetailId] = useState('');
  const [locationReviews, setLocationReviews] = useState<Record<string, LocationReview>>({});
  const [adjustmentAttempts] = useState<AdjustmentAttempts>(() => new Map());
  const [historyError, setHistoryError] = useState('');
  const [historyStatus, setHistoryStatus] = useState<MailJobStatus | ''>('');
  const [historyAction, setHistoryAction] = useState<Exclude<ScanAction, 'unknown'> | ''>('');
  const [historyFrom, setHistoryFrom] = useState('');
  const [historyTo, setHistoryTo] = useState('');
  const [historyCursors, setHistoryCursors] = useState<Array<string | null>>([null]);
  const [historyPage, setHistoryPage] = useState(0);
  const [historyNextCursor, setHistoryNextCursor] = useState<string | null>(null);
  const [historyRefreshKey, setHistoryRefreshKey] = useState(0);
  const [historyPollAttempts, setHistoryPollAttempts] = useState(0);
  const [cancelingScanEventId, setCancelingScanEventId] = useState('');
  const [, setClockTick] = useState(0);
  const identityRequestId = useRef(0);
  const workspaceRequestId = useRef(0);
  const historyRequestId = useRef(0);
  const peopleRequestId = useRef(0);
  const scanScope = useRef(0);
  const locationReviewRequests = useRef(new Map<string, symbol>());

  useEffect(() => {
    setScanWarning(null);
    return () => { scanScope.current += 1; };
  }, [selectedLocationId, token]);

  const canSend = isSendAllowed(license);
  const selectedLocation = locations.find((location) => location.location_id === selectedLocationId);
  const locationReview = locationReviews[selectedLocationId];
  const locationBlocked = Boolean(locationReview && locationReview.status !== 'verified');
  const locationScope = useMemo<LocationScope>(() => ({ token, user, selectedLocationId, locationReview }), [token, user, selectedLocationId, locationReview]);
  const activeLocationScope = useRef<LocationScope | null>(null);
  useLayoutEffect(() => {
    activeLocationScope.current = locationScope;
    return () => { activeLocationScope.current = null; };
  }, [locationScope]);
  const canScanHere = canSend && Boolean(selectedLocation?.is_active) && !locationBlocked;
  const manager = user?.role === 'tenant_manager';
  const people = !locationBlocked && peopleResult?.locationId === selectedLocationId ? peopleResult.items : [];
  const historyDateError = historyFrom && historyTo && historyFrom > historyTo
    ? '開始日は終了日以前にしてください。'
    : '';
  const historyQuery = useMemo<ScanHistoryQuery>(() => ({
    cursor: historyCursors[historyPage],
    status: historyStatus || undefined,
    action: historyAction || undefined,
    createdFrom: dateBoundary(historyFrom, false),
    createdTo: dateBoundary(historyTo, true),
  }), [historyCursors, historyPage, historyStatus, historyAction, historyFrom, historyTo]);
  const activeHistoryQuery = useRef(historyQuery);
  useLayoutEffect(() => { activeHistoryQuery.current = historyQuery; }, [historyQuery]);
  const exportDateError = historyDateError ? '' : getExportDateError(historyQuery);
  const exportDisabled = Boolean(historyDateError || exportDateError);
  const firstUnfilteredPage = historyPage === 0 && !historyStatus && !historyAction && !historyFrom && !historyTo;
  const visibleRecords = useMemo(() => {
    if (deviceHistory.locationId !== selectedLocationId) return emptyDeviceHistory.records;
    const { records, receipt } = deviceHistory;
    return firstUnfilteredPage && receipt && !records.some(record => record.scanEventId === receipt.scanEventId)
      ? [receipt, ...records].slice(0, HISTORY_PAGE_SIZE) : records;
  }, [deviceHistory, firstUnfilteredPage, selectedLocationId]);

  const resetHistoryPage = useCallback(() => {
    setDetailId('');
    setHistoryPage(0);
    setHistoryCursors([null]);
    setHistoryNextCursor(null);
    setHistoryPollAttempts(0);
  }, []);

  useEffect(() => {
    if (!visibleRecords.some((record) => record.status === 'waiting')) return;
    const timer = window.setInterval(() => setClockTick((value) => value + 1), 1_000);
    return () => window.clearInterval(timer);
  }, [visibleRecords]);

  const clearSession = useCallback(
    (message?: string) => {
      identityRequestId.current += 1;
      setLoginLoading(false);
      workspaceRequestId.current += 1;
      scanScope.current += 1;
      setWorkspaceLoading(false);
      setToken('');
      setUser(null);
      setLicense(null);
      setLocations([]);
      setSelectedLocationId('');
      setPeopleResult(null);
      peopleRequestId.current += 1;
      setHistoryTab('device');
      activeLocationScope.current = null;
      locationReviewRequests.current.clear();
      setLocationReviews({});
      adjustmentAttempts.clear();
      setDeviceHistory(emptyDeviceHistory);
      historyRequestId.current += 1;
      setHistoryError('');
      resetHistoryPage();
      setWorkspaceError(message ?? '');
    },
    [adjustmentAttempts, resetHistoryPage],
  );
  const expireSession = useCallback(() => clearSession(apiErrorLabel(401)), [clearSession]);
  const refreshDeviceHistory = useCallback(() => setHistoryRefreshKey(value => value + 1), []);

  const blockLocation = useCallback((locationId: string, status: 'checking' | 'denied') => {
    activeLocationScope.current = null;
    historyRequestId.current += 1;
    peopleRequestId.current += 1;
    scanScope.current += 1;
    setLocationReviews(current => ({ ...current, [locationId]: { status } }));
    setPeopleResult(null);
    setDeviceHistory(emptyDeviceHistory);
    setScanCode('');
    setScanWarning(null);
    setHistoryLoading(false);
    setHistoryError('');
    resetHistoryPage();
  }, [resetHistoryPage]);

  const verifyLocation = useCallback(async (accessToken: string, locationId: string) => {
    const check = Symbol();
    locationReviewRequests.current.set(locationId, check);
    blockLocation(locationId, 'checking');
    try {
      await Promise.all([
        api.getPeople(accessToken, locationId),
        api.getScanHistory(accessToken, locationId),
        api.getMissingScans(accessToken, locationId, {}),
      ]);
      if (locationReviewRequests.current.get(locationId) !== check) return;
      setLocationReviews(current => ({ ...current, [locationId]: { status: 'verified' } }));
    } catch (error) {
      if (locationReviewRequests.current.get(locationId) !== check) return;
      if (error instanceof ApiError && error.status === 401) { expireSession(); return; }
      const denied = error instanceof ApiError && (error.status === 403 || error.status === 404);
      setLocationReviews(current => ({ ...current, [locationId]: { status: denied ? 'denied' : 'unavailable' } }));
    } finally {
      if (locationReviewRequests.current.get(locationId) === check) locationReviewRequests.current.delete(locationId);
    }
  }, [api, blockLocation, expireSession]);

  const handleManualAccessDenied = useCallback(() => {
    if (!locationScope.selectedLocationId || !sameLocationAuthorization(activeLocationScope.current, locationScope)) return;
    void verifyLocation(locationScope.token, locationScope.selectedLocationId);
  }, [locationScope, verifyLocation]);

  const loadWorkspace = useCallback(
    async (accessToken: string) => {
      const requestId = ++workspaceRequestId.current;
      setWorkspaceLoading(true);
      setWorkspaceError('');

      try {
        const [licenseResponse, locationResponse] = await Promise.all([
          api.getLicense(accessToken),
          api.getLocations(accessToken),
        ]);
        if (requestId !== workspaceRequestId.current) return;
        setLicense(licenseResponse);
        setLocations(locationResponse);
        setSelectedLocationId((current) => {
          if (current && locationResponse.some((location) => location.location_id === current)) {
            return current;
          }
          return locationResponse.find(location => location.is_active)?.location_id ?? locationResponse[0]?.location_id ?? '';
        });
      } catch (error) {
        if (requestId !== workspaceRequestId.current) return;
        if (error instanceof ApiError && error.status === 401) {
          clearSession(apiErrorLabel(401));
          return;
        }
        setWorkspaceError(getFriendlyError(error));
      } finally {
        if (requestId === workspaceRequestId.current) setWorkspaceLoading(false);
      }
    },
    [api, clearSession],
  );

  const loadHistory = useCallback(
    async (accessToken: string, locationId: string, query: ScanHistoryQuery, background = false) => {
      const authorization = activeLocationScope.current;
      const requestId = ++historyRequestId.current;
      if (!background) {
        setHistoryLoading(true);
      }
      setHistoryError('');
      try {
        const response = await api.getScanHistory(accessToken, locationId, query);
        if (requestId !== historyRequestId.current) return;
        setScanWarning(current => current && response.items.some(item =>
          item.scan_event_id === current.id && !item.same_action_warning) ? null : current);
        const rows = response.items.slice(0, HISTORY_PAGE_SIZE).map(historyItemToRecord);
        const returned = new Set(rows.map(row => row.scanEventId));
        const checkedAt = Date.now();
        setDeviceHistory(previous => {
          const current = previous.locationId === locationId ? previous : emptyDeviceHistory;
          const { receipt } = current;
          const keepReceipt = receipt && !returned.has(receipt.scanEventId) && canCancelAt(receipt, checkedAt);
          // A different page or filter can omit a still-cancellable event without changing its status.
          const remembered = current.cancelCandidates.filter(row => !returned.has(row.scanEventId));
          const cancelCandidates = [...rows, ...remembered].filter(row => canCancelAt(row, checkedAt));
          return { locationId, records: rows, cancelCandidates, receipt: keepReceipt ? receipt : null };
        });
        setHistoryNextCursor(response.next_cursor);
      } catch (error) {
        if (error instanceof ApiError && (error.status === 403 || error.status === 404)) {
          if (authorization?.selectedLocationId === locationId && authorization === activeLocationScope.current) {
            blockLocation(locationId, 'denied');
          }
          return;
        }
        if (requestId !== historyRequestId.current) return;
        if (error instanceof ApiError && error.status === 401) {
          clearSession(apiErrorLabel(401));
          return;
        }
        setHistoryError(getFriendlyError(error));
      } finally {
        if (!background && requestId === historyRequestId.current) {
          setHistoryLoading(false);
        }
      }
    },
    [api, blockLocation, clearSession],
  );

  useEffect(() => {
    const requestId = ++identityRequestId.current;
    setLoginFormReady(true);
    api.getMe().then((response) => {
      if (requestId !== identityRequestId.current) return;
      const session = 'cookie-session';
      setToken(session);
      setUser({
        tenant_name: response.user.tenant_name?.trim(),
        username: response.user.username,
        email: response.user.email,
        role: response.user.role,
      });
      void loadWorkspace(session);
    }).catch(() => {
      if (requestId === identityRequestId.current) clearSession();
    });
    return () => { identityRequestId.current += 1; };
  }, [api, clearSession, loadWorkspace]);

  useEffect(() => {
    let current = true;
    setBulkMailSession(null);
    if (user?.role === 'operator' || user?.role === 'tenant_manager') {
      void api.getBulkMailAvailability().then((result) => {
        if (current && result?.available === true) setBulkMailSession(user);
      }).catch(() => { /* The optional link stays hidden. Scanning remains available. */ });
    }
    return () => { current = false; };
  }, [api, user]);

  useEffect(() => {
    if (!token || !selectedLocationId || locationBlocked) {
      return;
    }

    const requestId = ++peopleRequestId.current;
    setWorkspaceError('');

    api
      .getPeople(token, selectedLocationId)
      .then((peopleResponse) => {
        if (requestId === peopleRequestId.current) {
          setPeopleResult({ locationId: selectedLocationId, items: peopleResponse });
        }
      })
      .catch((error) => {
        if (requestId !== peopleRequestId.current) {
          return;
        }
        if (error instanceof ApiError && error.status === 401) {
          clearSession(apiErrorLabel(401));
          return;
        }
        setPeopleResult(null);
        setWorkspaceError(getFriendlyError(error));
      });

    return () => {
      peopleRequestId.current += 1;
    };
  }, [api, clearSession, locationBlocked, locationReview, selectedLocationId, token]);

  useEffect(() => {
    if (!token || !selectedLocationId || locationBlocked) {
      historyRequestId.current += 1;
      setDeviceHistory(emptyDeviceHistory);
      setHistoryNextCursor(null);
      setHistoryError('');
      return;
    }
    historyRequestId.current += 1;
    setDeviceHistory(current => current.locationId === selectedLocationId ? { ...current, records: [] } : emptyDeviceHistory);
    setHistoryNextCursor(null);
    setHistoryPollAttempts(0);
    if (historyDateError) {
      setHistoryError(historyDateError);
      setHistoryLoading(false);
      return;
    }
    void loadHistory(token, selectedLocationId, historyQuery);
    return () => { historyRequestId.current += 1; };
  }, [historyDateError, historyQuery, historyRefreshKey, loadHistory, locationBlocked, locationReview, selectedLocationId, token]);

  useEffect(() => {
    if (
      !token ||
      !selectedLocationId ||
      locationBlocked ||
      historyLoading ||
      !shouldPollHistory(visibleRecords, historyPollAttempts)
    ) {
      return;
    }

    const timer = window.setTimeout(() => {
      setHistoryPollAttempts((current) => current + 1);
      void loadHistory(token, selectedLocationId, historyQuery, true);
    }, HISTORY_POLL_INTERVAL_MS);
    return () => window.clearTimeout(timer);
  }, [historyLoading, historyPollAttempts, historyQuery, loadHistory, locationBlocked, selectedLocationId, token, visibleRecords]);

  async function handleLogin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // A manual login supersedes any pending session restoration.
    const requestId = ++identityRequestId.current;
    setLoginLoading(true);
    setLoginError('');

    try {
      const response = await api.login({
        tenant_code: tenantCode.trim().toUpperCase(),
        identifier: identifier.trim(),
        password,
      });
      if (requestId !== identityRequestId.current) return;
      if (response.user.must_change_password) {
        setPassword('');
        window.location.assign('/change-password');
        return;
      }
      const session = 'cookie-session';
      setToken(session);
      setUser({
        tenant_name: response.user.tenant_name?.trim(),
        username: response.user.username,
        email: response.user.email,
        role: response.user.role,
      });
      setPassword('');
      await loadWorkspace(session);
    } catch (error) {
      if (requestId === identityRequestId.current) setLoginError(getFriendlyError(error));
    } finally {
      if (requestId === identityRequestId.current) setLoginLoading(false);
    }
  }

  async function handleScan(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!token || !selectedLocation || !scanCode.trim() || !canScanHere) {
      return;
    }

    setScanLoading(true);
    const scope = scanScope.current;
    setScanWarning(null);
    setWorkspaceError('');

    try {
      const result = await api.createScanEvent(token, selectedLocation.location_id, scanCode);
      if (scanScope.current !== scope) return;
      if (result.same_action_warning) {
        setScanWarning({ id: result.scan_event_id, action: result.action });
      }
      const locationId = selectedLocation.location_id;
      const receivedAt = Date.now();
      const serverOffsetMs = new Date(result.server_time).getTime() - receivedAt;
      setDeviceHistory(previous => {
        const current = previous.locationId === locationId ? previous : emptyDeviceHistory;
        if (!result.server_time) return { ...current, receipt: null };
        const others = current.cancelCandidates.filter(row => row.scanEventId !== result.scan_event_id && canCancelAt(row, receivedAt));
        const lifecycle = {
          status: result.mail_status,
          canCancel: result.can_cancel,
          cancelUntil: result.cancel_until,
          canceledAt: result.canceled_at,
          effectiveStatus: result.effective_status,
          serverOffsetMs,
        };
        if (result.deduplicated) {
          const matched = current.cancelCandidates.find(record => record.scanEventId === result.scan_event_id && record.mailJobId === result.mail_job_id);
          const updated = matched ? { ...matched, ...lifecycle } : null;
          const receipt = updated && canCancelAt(updated, receivedAt) ? updated : null;
          return { ...current, receipt, cancelCandidates: receipt ? [receipt, ...others] : others };
        }
        const receipt: ScanRecord = {
          ...lifecycle,
          scanEventId: result.scan_event_id,
          mailJobId: result.mail_job_id,
          scanCode: scanCode.trim(),
          action: result.action,
          effectiveAction: result.effective_status === 'canceled' ? null : result.action,
          adjusted: false,
          actionSource: result.action_source,
          sameActionWarning: result.same_action_warning,
          personName: people.find(person => person.person_code === result.person_code)?.person_name ?? result.person_code,
          receivedAt: '',
        };
        return { ...current, locationId, receipt, cancelCandidates: canCancelAt(receipt, receivedAt) ? [receipt, ...others] : others };
      });
      setHistoryTab('device');
      setHistoryStatus('');
      setHistoryAction('');
      setHistoryFrom('');
      setHistoryTo('');
      resetHistoryPage();
      setHistoryRefreshKey((current) => current + 1);
      setScanCode('');
    } catch (error) {
      if (scanScope.current !== scope) return;
      if (error instanceof ApiError && error.status === 401) {
        clearSession(apiErrorLabel(401));
        return;
      }
      setWorkspaceError(getFriendlyError(error));
      await loadHistory(token, selectedLocation.location_id, activeHistoryQuery.current, true);
    } finally {
      setScanLoading(false);
    }
  }

  async function handleCancel(record: ScanRecord) {
    if (!token || locationBlocked || !record.canCancel || record.status !== 'waiting') return;
    setCancelingScanEventId(record.scanEventId);
    const scope = scanScope.current;
    setWorkspaceError('');
    try {
      const response = await api.cancelScanEvent(token, record.scanEventId);
      if (scanScope.current !== scope) return;
      setDetailId(current => current === record.scanEventId ? '' : current);
      setScanWarning(current => current?.id === record.scanEventId ? null : current);
      const canceled = (item: ScanRecord) =>
        item.scanEventId === record.scanEventId
          ? {
              ...item,
              status: response.mail_status,
              effectiveStatus: response.effective_status,
              effectiveAction: null,
              sameActionWarning: null,
              canCancel: false,
              canceledAt: response.canceled_at,
              serverOffsetMs: new Date(response.server_time).getTime() - Date.now(),
            }
          : item;
      const filteredByAction = Boolean(activeHistoryQuery.current.action);
      setDeviceHistory(current => ({ ...current, records: filteredByAction
        ? current.records.filter(item => item.scanEventId !== record.scanEventId) : current.records.map(canceled), receipt: current.receipt ? canceled(current.receipt) : null,
        cancelCandidates: current.cancelCandidates.filter(item => item.scanEventId !== record.scanEventId) }));
      if (selectedLocationId) void loadHistory(token, selectedLocationId, activeHistoryQuery.current, true);
    } catch (error) {
      if (scanScope.current !== scope) return;
      setDetailId(current => current === record.scanEventId ? '' : current);
      if (error instanceof ApiError && error.status === 401) {
        clearSession(apiErrorLabel(401));
        return;
      }
      setWorkspaceError(
        error instanceof ApiError && error.status === 409
          ? 'キャンセル期限が過ぎたか、送信が始まりました。最新の状態を確認しています。'
          : 'キャンセル結果を確認できませんでした。最新の状態を確認しています。',
      );
      if (selectedLocationId) await loadHistory(token, selectedLocationId, activeHistoryQuery.current, true);
    } finally {
      setCancelingScanEventId('');
    }
  }

  if (!token) {
    return (
      <main className="min-h-screen bg-stone-100 text-slate-950">
        <section className="mx-auto flex min-h-screen w-full max-w-6xl items-center px-6 py-10">
          <div className="grid w-full gap-8 lg:grid-cols-[1fr_420px]">
            <div className="self-center">
              <p className="text-sm font-semibold uppercase tracking-wide text-emerald-700">Poolduck Mail</p>
              <h1 className="mt-3 max-w-2xl text-4xl font-semibold leading-tight">入退室メール通知</h1>
              <p className="mt-4 max-w-xl text-base leading-7 text-slate-600">
                ログインして拠点を選び、利用者の入室・退室コードをスキャンすると、入退室を記録してメールで通知します。
              </p>
              <a href="/help" target="_blank" rel="noopener noreferrer" className="mt-5 inline-flex rounded-md border border-emerald-700 px-4 py-2 text-sm font-semibold text-emerald-800 hover:bg-emerald-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-700">
                利用ガイド（新しいタブで開きます）
              </a>
            </div>

            <form onSubmit={handleLogin} className="rounded-md border border-slate-200 bg-white p-6 shadow-sm">
              <div className="mb-5">
                <h2 className="text-xl font-semibold">ログイン</h2>
                <p className="mt-1 text-sm text-slate-500">管理者はメールアドレス、オペレーターはユーザー名または登録済みのメールアドレスでログインしてください。</p>
              </div>

              <label className="mb-4 block text-sm font-medium">
                テナントコード
                <input
                  data-testid="tenant-code-input"
                  title="テナントコードを半角英数字10文字で入力してください。"
                  disabled={!loginFormReady}
                  name="organization"
                  autoCapitalize="characters"
                  autoComplete="organization"
                  maxLength={10}
                  pattern="[0-9A-HJKMNP-TV-Z]{10}"
                  placeholder="例：10CA000001"
                  value={tenantCode}
                  onChange={(event) =>
                    setTenantCode(event.target.value.toUpperCase())
                  }
                  className="mt-2 w-full rounded-md border border-slate-300 px-3 py-2 text-sm outline-none focus:border-emerald-600 focus:ring-2 focus:ring-emerald-100"
                  required
                />
              </label>

              <label className="mb-4 block text-sm font-medium">
                ユーザー名またはメールアドレス
                <input
                  data-testid="identifier-input"
                  disabled={!loginFormReady}
                  type="text"
                  name="username"
                  autoComplete="username"
                  value={identifier}
                  onChange={(event) => setIdentifier(event.target.value)}
                  className="mt-2 w-full rounded-md border border-slate-300 px-3 py-2 text-sm outline-none focus:border-emerald-600 focus:ring-2 focus:ring-emerald-100"
                  required
                />
              </label>

              <label className="mb-5 block text-sm font-medium">
                パスワード
                <input
                  data-testid="password-input"
                  disabled={!loginFormReady}
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  className="mt-2 w-full rounded-md border border-slate-300 px-3 py-2 text-sm outline-none focus:border-emerald-600 focus:ring-2 focus:ring-emerald-100"
                  required
                />
              </label>

              {loginError ? (
                <div className="mb-4 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
                  {loginError}
                </div>
              ) : null}

              <button
                data-testid="login-submit"
                type="submit"
                disabled={!loginFormReady || loginLoading}
                className="w-full rounded-md bg-emerald-700 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-800 disabled:cursor-not-allowed disabled:bg-slate-300"
              >
                {loginLoading ? 'ログイン中' : 'ログイン'}
              </button>
            </form>
          </div>
        </section>
      </main>
    );
  }

  const reviewPanel = locationBlocked && <div className="flex flex-wrap items-center justify-between gap-2 p-4">
    {locationReview?.status === 'checking' ? <p role="status" className="text-sm">拠点の権限を再確認しています…</p> : <>
      <p role="alert" className="text-sm text-red-700">{locationReview?.status === 'denied'
        ? `この拠点の${historyTab === 'manual' ? '手動登録の履歴' : 'スキャン履歴'}を閲覧する権限がありません。` : '現在、拠点の権限を確認できません。'}</p>
      <button type="button" className={historyButtonClass} onClick={() => void verifyLocation(token, selectedLocationId)}>拠点の権限を再確認</button>
    </>}
  </div>;

  return (
    <main className="min-h-screen bg-stone-100 text-slate-950">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-7xl flex-wrap items-end justify-between gap-4 px-6 py-4">
          <div className="min-w-0 max-w-full">
            <div className="flex min-w-0 items-baseline gap-3">
              <p className="shrink-0 whitespace-nowrap text-lg font-semibold uppercase tracking-wide text-emerald-700">Poolduck Mail</p>
              {user?.tenant_name && (
                <span title={user.tenant_name} className="min-w-0 max-w-48 truncate text-sm font-medium text-slate-700">
                  {user.tenant_name}
                </span>
              )}
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-2">
              <h1 className="text-2xl font-semibold">スキャン</h1>
              <a href="/help" target="_blank" rel="noopener noreferrer" className="rounded-md border border-emerald-700 px-2 py-0.5 text-xs font-medium leading-5 text-emerald-800 hover:bg-emerald-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-700">
                利用ガイド
              </a>
            </div>
          </div>
          <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-3 text-sm">
            <span className="hidden min-w-0 break-all text-slate-500 sm:inline">
              {user?.username ?? user?.email ?? 'ログイン中'}
            </span>
            <a href="/people" className="rounded-md border border-slate-300 px-3 py-2 font-medium hover:bg-slate-50">
              利用者管理
            </a>
            {user && bulkMailSession === user && (
              <a href="/bulk-mail" className="rounded-md border border-slate-300 px-3 py-2 font-medium hover:bg-slate-50">一斉メール</a>
            )}
            {user?.role === 'tenant_manager' ? (
              <>
                <a href="/users" className="rounded-md border border-slate-300 px-3 py-2 font-medium hover:bg-slate-50">アカウント管理</a>
                <a href="/locations" className="rounded-md border border-slate-300 px-3 py-2 font-medium hover:bg-slate-50">拠点管理</a>
                <a href="/audit" className="rounded-md border border-slate-300 px-3 py-2 font-medium hover:bg-slate-50">操作履歴</a>
              </>
            ) : null}
            <button
              type="button"
              onClick={() => void api.logout().finally(() => clearSession())}
              className="rounded-md border border-slate-300 bg-white px-3 py-2 font-medium hover:bg-slate-50"
            >
              ログアウト
            </button>
          </div>
        </div>
      </header>

      <section className="mx-auto grid max-w-7xl grid-cols-1 gap-5 px-6 py-6 lg:grid-cols-[340px_minmax(0,1fr)]">
        <aside className="min-w-0 space-y-5">
          <section className="rounded-md border border-slate-200 bg-white p-4">
            <div className="flex items-start justify-between gap-3">
              <h2 className="text-base font-semibold">契約状況</h2>
              <span
                data-testid="license-status"
                className={`rounded-md px-2 py-1 text-xs font-semibold ${
                  canSend ? 'bg-emerald-100 text-emerald-800' : 'bg-red-100 text-red-700'
                }`}
              >
                {licenseStatusLabel(license?.status)}
              </span>
            </div>
            <dl className="mt-4 grid grid-cols-1 gap-3 text-sm">
              <div>
                <dt className="text-slate-500">メール送信</dt>
                <dd className="font-semibold">{canSend ? '送信可能' : '送信不可'}</dd>
              </div>
              {manager && (license?.end_at || license?.expired_at) && <div>
                <dt className="text-slate-500">有効期限</dt>
                <dd className="font-semibold">{formatDateTime(license.end_at ?? license.expired_at)}</dd>
              </div>}
            </dl>
          </section>

          <section className="rounded-md border border-slate-200 bg-white p-4">
            <label className="block text-sm font-semibold">
              拠点
              <select
                data-testid="location-select"
                value={selectedLocationId}
                onChange={(event) => {
                  const locationId = event.target.value;
                  if (locationId === selectedLocationId) return;
                  activeLocationScope.current = null;
                  historyRequestId.current += 1;
                  peopleRequestId.current += 1;
                  scanScope.current += 1;
                  setDeviceHistory(emptyDeviceHistory);
                  setSelectedLocationId(locationId);
                  resetHistoryPage();
                }}
                className="mt-2 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm outline-none focus:border-emerald-600 focus:ring-2 focus:ring-emerald-100"
              >
                {locations.map((location) => (
                  <option key={location.location_id} value={location.location_id}>
                    {location.location_name} / {location.location_code}{location.is_active ? '' : '（停止中）'}
                  </option>
                ))}
              </select>
            </label>
          </section>

          <section className="rounded-md border border-slate-200 bg-white p-4">
            <h2 className="text-base font-semibold">利用者一覧</h2>
            <div className="mt-3 max-h-80 overflow-auto">
              <table className="w-full min-w-[18rem] text-left text-sm">
                <thead className="sticky top-0 bg-white text-xs uppercase text-slate-500">
                  <tr>
                    <th className="border-b border-slate-200 py-2 pr-2">氏名</th>
                    <th className="border-b border-slate-200 py-2 pr-2">利用者コード</th>
                    <th className="border-b border-slate-200 py-2">メールアドレス</th>
                  </tr>
                </thead>
                <tbody>
                  {people.map((person) => (
                    <tr key={person.person_id}>
                      <td className="border-b border-slate-100 max-w-32 break-words py-2 pr-2">{person.person_name}</td>
                      <td className="border-b border-slate-100 py-2 pr-2 font-mono text-xs">{person.scan_code}</td>
                      <td className="border-b border-slate-100 max-w-32 break-all py-2 text-xs">{person.email_masked}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {!people.length ? <p className="py-4 text-sm text-slate-500">登録済みの利用者はいません</p> : null}
            </div>
          </section>
        </aside>

        <section className="min-w-0 space-y-5">
          {workspaceError ? (
            <div className="rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
              {workspaceError}
            </div>
          ) : null}

          <form onSubmit={handleScan} className="rounded-md border border-slate-200 bg-white p-4">
            <div className="flex flex-col gap-3 md:flex-row md:items-end">
              <label className="flex-1 text-sm font-semibold">
                入退室コード
                <input
                  data-testid="scan-code-input"
                  value={scanCode}
                  onChange={(event) => setScanCode(event.target.value)}
                  className="mt-2 w-full rounded-md border border-slate-300 px-3 py-3 font-mono text-base outline-none focus:border-emerald-600 focus:ring-2 focus:ring-emerald-100"
                  disabled={!canScanHere || workspaceLoading}
                  autoFocus
                  placeholder="入退室コードをスキャン"
                />
              </label>
              <button
                data-testid="scan-submit"
                type="submit"
                disabled={!canScanHere || !scanCode.trim() || scanLoading || workspaceLoading}
                className="rounded-md bg-emerald-700 px-5 py-3 text-sm font-semibold text-white hover:bg-emerald-800 disabled:cursor-not-allowed disabled:bg-slate-300"
              >
                {scanLoading ? '登録中' : 'スキャンを登録'}
              </button>
            </div>
            {!canSend && (license?.status === 'expired' || license?.status === 'suspended') ? (
              <p className="mt-3 text-sm text-red-700">
                {license.status === 'expired' ? '契約の有効期限が切れています。' : 'ご利用を停止しています。'}
                {'スキャンとメール送信はできません。'}
                {`${user?.role === 'tenant_manager' ? '運営窓口' : '管理者'}にお問い合わせください。`}
              </p>
            ) : null}
            {selectedLocation && !selectedLocation.is_active && <p className="mt-3 text-sm text-slate-600">この拠点は現在、利用停止中です。履歴は閲覧できます。</p>}
            {scanWarning && (
              <p role="status" className="mt-3 text-sm text-amber-800">
                {scanActionLabel(scanWarning.action)}を記録しました。前回と同じ区分です。{repeatedScanHint(scanWarning.action)}
              </p>
            )}
          </form>

          <section className="rounded-md border border-slate-200 bg-white">
            <div role="tablist" aria-label="スキャン履歴" className="flex gap-1 border-b border-slate-200 px-3 pt-2">
              {(['device', 'manual'] as const).map(tab => <button type="button" role="tab" key={tab} id={`history-tab-${tab}`}
                aria-controls={`history-panel-${tab}`} aria-selected={historyTab === tab} tabIndex={historyTab === tab ? 0 : -1}
                className={`rounded-t-md px-3 py-2 text-sm font-semibold ${historyTab === tab ? 'border-b-2 border-emerald-700 text-emerald-800' : 'text-slate-600 hover:bg-slate-50'}`}
                onClick={() => { setDetailId(''); setHistoryTab(tab); }}
                onKeyDown={event => {
                  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
                  event.preventDefault();
                  const next = event.key === 'Home' ? 'device' : event.key === 'End' ? 'manual' : tab === 'device' ? 'manual' : 'device';
                  setDetailId('');
                  setHistoryTab(next);
                  document.getElementById(`history-tab-${next}`)?.focus();
                }}>{tab === 'device' ? '端末スキャン' : '入退室の手動登録'}</button>)}
            </div>
            <div id="history-panel-manual" role="tabpanel" aria-labelledby="history-tab-manual" hidden={historyTab !== 'manual'}>
              {historyTab === 'manual' && (locationBlocked ? reviewPanel : <MissingScanHistory key={`${selectedLocationId}:${user?.role}`} api={api} token={token}
                  manager={manager} location={selectedLocation} people={people} writable={canSend} onSessionExpired={expireSession}
                  attempts={adjustmentAttempts} onHistoryChanged={refreshDeviceHistory} onAccessDenied={handleManualAccessDenied} />)}
            </div>
            <div id="history-panel-device" role="tabpanel" aria-labelledby="history-tab-device" hidden={historyTab !== 'device'}>
            {locationBlocked ? historyTab === 'device' && reviewPanel : <>
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-200 px-4 py-3">
              <h2 className="text-base font-semibold">スキャン履歴</h2>
              {user?.role === 'tenant_manager' && selectedLocationId ? (
                <div key={`${selectedLocationId}:${historyStatus}:${historyAction}:${historyFrom}:${historyTo}`} className="order-last flex flex-wrap gap-2 sm:order-none">
                  <HistoryExportButton
                    label="スキャン"
                    locationId={selectedLocationId}
                    filters={historyQuery}
                    disabled={exportDisabled}
                    download={api.exportScanEvents}
                  />
                  <HistoryExportButton
                    label="メール"
                    locationId={selectedLocationId}
                    filters={historyQuery}
                    disabled={exportDisabled}
                    download={api.exportMailJobs}
                  />
                </div>
              ) : null}
              <button
                type="button"
                data-testid="history-refresh"
                disabled={historyLoading || !selectedLocationId}
                onClick={() => {
                  setDetailId('');
                  setHistoryPollAttempts(0);
                  if (!historyDateError) void loadHistory(token, selectedLocationId, historyQuery);
                }}
                className="rounded-md border border-slate-300 bg-white px-3 py-2 text-xs font-medium hover:bg-slate-50 disabled:cursor-not-allowed disabled:text-slate-400"
              >
                {historyLoading ? '読み込み中' : '更新'}
              </button>
            </div>
            <div className="grid gap-3 border-b border-slate-200 px-4 py-3 sm:grid-cols-2 xl:grid-cols-[repeat(4,minmax(0,1fr))_auto] xl:items-end">
              <label className="text-sm font-medium">メール送信状況
                <select data-testid="history-status-filter" value={historyStatus} onChange={(event) => {
                  setHistoryStatus(event.target.value as MailJobStatus | '');
                  resetHistoryPage();
                }} className="mt-1 block w-full min-w-0 rounded-md border border-slate-300 bg-white px-2 py-2">
                  <option value="">すべての状態</option>
                  {(['waiting', 'queued', 'processing', 'sent', 'failed', 'canceled', 'delivery_unknown'] as const).map((status) => (
                    <option key={status} value={status}>{mailStatusLabel(status)}</option>
                  ))}
                </select>
              </label>
              <label className="text-sm font-medium">入退室区分
                <select data-testid="history-action-filter" value={historyAction} onChange={(event) => {
                  setHistoryAction(event.target.value as typeof historyAction);
                  resetHistoryPage();
                }} className="mt-1 block w-full min-w-0 rounded-md border border-slate-300 bg-white px-2 py-2">
                  <option value="">すべての区分</option>
                  <option value="entry">入室</option>
                  <option value="exit">退室</option>
                </select>
              </label>
              <label className="text-sm font-medium">開始日
                <input data-testid="history-from-filter" type="date" value={historyFrom} onChange={(event) => {
                  setHistoryFrom(event.target.value);
                  resetHistoryPage();
                }} className="mt-1 block w-full min-w-0 rounded-md border border-slate-300 px-2 py-2" />
              </label>
              <label className="text-sm font-medium">終了日
                <input data-testid="history-to-filter" type="date" value={historyTo} onChange={(event) => {
                  setHistoryTo(event.target.value);
                  resetHistoryPage();
                }} className="mt-1 block w-full min-w-0 rounded-md border border-slate-300 px-2 py-2" />
              </label>
              <button type="button" data-testid="history-clear-filters" onClick={() => {
                setHistoryStatus('');
                setHistoryAction('');
                setHistoryFrom('');
                setHistoryTo('');
                resetHistoryPage();
              }} className="rounded-md border border-slate-300 px-3 py-2 text-sm font-medium hover:bg-slate-50">絞り込みをクリア</button>
            </div>
            {historyError ? <p role="alert" className="px-4 py-3 text-sm text-red-700">{historyError}</p> : null}
            {historyTab === 'device' && detailId && !historyError && <DeviceScanDetail key={`${selectedLocationId}:${user?.role}:${detailId}`}
              api={api} token={token} eventId={detailId} locationId={selectedLocationId} manager={manager} writable={canSend} attempts={adjustmentAttempts}
              onClose={() => setDetailId('')} onSessionExpired={expireSession} onHistoryChanged={refreshDeviceHistory} />}
            {user?.role === 'tenant_manager' && selectedLocationId ? (
              <p role="status" className="px-4 py-2 text-sm text-red-700 empty:py-0">{exportDateError}</p>
            ) : null}
            <div className="overflow-x-auto">
              <table aria-label="スキャン履歴" className="w-full min-w-[736px] table-fixed text-left text-sm">
                <colgroup>
                  <col className="w-1/6" />
                  <col className="w-32" />
                  <col />
                  <col className="w-32" />
                  <col className="w-52" />
                </colgroup>
                <thead className="bg-slate-50 text-xs uppercase text-slate-500">
                  <tr>
                    <th scope="col" className="px-4 py-3">利用者名</th>
                    <th scope="col" className="px-4 py-3">利用者コード</th>
                    <th scope="col" className="px-2 py-3">入退室区分</th>
                    <th scope="col" className="px-2 py-3">日時</th>
                    <th scope="col" className="px-4 py-3">送信状況</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleRecords.map((record) => {
                    const remaining = record.status === 'waiting'
                      ? cancellationSecondsRemaining(record.cancelUntil, record.serverOffsetMs) : 0;
                    const canceling = cancelingScanEventId === record.scanEventId;
                    const showCountdown = record.canCancel && remaining > 0 && !canceling;
                    return <tr key={record.scanEventId}>
                      <td className="break-words border-t border-slate-100 px-4 py-3">{record.personName}</td>
                      <td className="border-t border-slate-100 break-all px-4 py-3 font-mono text-xs">{record.scanCode}</td>
                      <td className="whitespace-normal break-words border-t border-slate-100 px-2 py-3">
                        <div data-testid="scan-action">
                        <span
                          title={scanActionSourceLabel(record.actionSource)}
                          className={`rounded-md px-2 py-1 text-xs font-semibold ${
                            record.effectiveAction === 'entry'
                              ? 'bg-sky-100 text-sky-800'
                              : record.effectiveAction === 'exit'
                                ? 'bg-violet-100 text-violet-800'
                                : 'bg-slate-200 text-slate-700'
                          }`}
                        >
                          {record.effectiveAction === null ? '有効な記録なし' : scanActionLabel(record.effectiveAction)}
                        </span>
                        {record.adjusted && <span className="ml-2 text-xs text-emerald-800">訂正済み</span>}
                        {(record.adjusted || record.effectiveAction === null) && <p className="mt-1 text-xs text-slate-600">スキャン時の区分：{scanActionLabel(record.action)}</p>}
                        </div>
                        {record.sameActionWarning && (
                          <div className="mt-2 text-xs text-amber-800">
                            <p>{record.effectiveAction === 'entry' || record.effectiveAction === 'exit'
                              ? `${scanActionLabel(record.effectiveAction)}が続けて記録されました。`
                              : '前回の記録をご確認ください。'}</p>
                            <details>
                              <summary className="cursor-pointer">{record.sameActionWarning.previous_adjustment_id ? '前回の記録（手動登録）' : '前回のスキャン'}</summary>
                              <p>{repeatedScanHint(record.effectiveAction)}</p>
                              <time dateTime={record.sameActionWarning.previous_received_at}>
                                {formatDateTime(record.sameActionWarning.previous_received_at)}
                              </time>
                            </details>
                          </div>
                        )}
                      </td>
                      <td className="border-t border-slate-100 px-2 py-3 text-xs">{formatDateTime(record.receivedAt)}</td>
                      <td className="border-t border-slate-100 px-4 py-3">
                        <span
                          data-testid="mail-status"
                          className={`rounded-md px-2 py-1 text-xs font-semibold ${
                            record.status === 'sent'
                              ? 'bg-emerald-100 text-emerald-800'
                              : record.status === 'failed'
                                ? 'bg-red-100 text-red-700'
                                : 'bg-amber-100 text-amber-800'
                          }`}
                        >
                          {mailStatusLabel(record.status)}{showCountdown && '（取消期間中）'}
                        </span>
                        {record.failureMessage ? (
                          <p className="mt-1 max-w-md break-words text-xs text-slate-500">{record.failureMessage}</p>
                        ) : null}
                        <div className="mt-2 flex flex-wrap gap-2">
                          <button type="button" className={historyButtonClass} onClick={() => setDetailId(record.scanEventId)}>スキャンの詳細を表示</button>
                          {record.status === 'waiting' && (
                            <button
                              type="button"
                              data-testid="scan-cancel"
                              disabled={!showCountdown}
                              onClick={() => void handleCancel(record)}
                              className="rounded-md border border-red-300 bg-white px-2 py-1 text-xs font-medium text-red-700 hover:bg-red-50 disabled:cursor-not-allowed disabled:border-slate-200 disabled:text-slate-400"
                            >
                              {canceling ? '取り消し中…' : showCountdown ? (
                                <>
                                  スキャンと送信を取り消す
                                  <span className="block whitespace-nowrap font-semibold tabular-nums">（残り{remaining}秒）</span>
                                </>
                              ) : remaining > 0 ? '取り消し不可' : '取消期間終了'}
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>;
                  })}
                  {!visibleRecords.length && !historyError ? (
                    <tr>
                      <td colSpan={5} className="px-4 py-8 text-sm text-slate-500">
                        {historyLoading ? 'スキャン履歴を読み込んでいます…' : 'スキャン履歴はありません'}
                      </td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 px-4 py-3 text-sm">
              <button type="button" data-testid="history-previous" disabled={historyLoading || historyPage === 0} onClick={() => { setDetailId(''); setHistoryPage((page) => page - 1); }} className="rounded-md border border-slate-300 px-3 py-2 disabled:cursor-not-allowed disabled:text-slate-400">前へ</button>
              <span>{historyPage + 1}ページ目（最大{HISTORY_PAGE_SIZE}件）</span>
              <button type="button" data-testid="history-next" disabled={historyLoading || !!historyError || !historyNextCursor} onClick={() => {
                if (!historyNextCursor) return;
                setDetailId('');
                setHistoryCursors((current) => [...current.slice(0, historyPage + 1), historyNextCursor]);
                setHistoryPage((page) => page + 1);
              }} className="rounded-md border border-slate-300 px-3 py-2 disabled:cursor-not-allowed disabled:text-slate-400">次へ</button>
            </div>
            </>}
            </div>
          </section>
        </section>
      </section>
    </main>
  );
}
