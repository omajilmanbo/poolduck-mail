'use client';

import { useEffect, useState } from 'react';
import { ApiError, ScanHistoryDetail, createApiClient, scanActionLabel } from '../src/api/client';
import { AdjustmentAttempts, AdjustmentEvidence, HistoryDetail, HistoryTime, ScanAdjustmentForm, historyButtonClass, isHistoryDenied } from './ScanAdjustmentControls';

export function DeviceScanDetail({ api, token, eventId, locationId, manager, writable, attempts, onClose, onSessionExpired, onHistoryChanged }: {
  api: ReturnType<typeof createApiClient>;
  token: string;
  eventId: string;
  locationId: string;
  manager: boolean;
  writable: boolean;
  attempts: AdjustmentAttempts;
  onClose: () => void;
  onSessionExpired: () => void;
  onHistoryChanged: () => void;
}) {
  const [detail, setDetail] = useState<ScanHistoryDetail | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let current = true;
    void api.getScanHistoryDetail(token, eventId).then((item) => {
      if (!current) return;
      if (item.location_id !== locationId || item.scan_event_id !== eventId) {
        setError('当前扫码无法访问。');
        return;
      }
      setDetail(item);
    }).catch((failure: unknown) => {
      if (!current) return;
      if (failure instanceof ApiError && failure.status === 401) onSessionExpired();
      else setError(isHistoryDenied(failure) ? '当前扫码无法访问。' : '无法加载扫码详情，请重试。');
    });
    return () => { current = false; };
  }, [api, eventId, locationId, onSessionExpired, revision, token]);

  function reload(message: string) {
    setDetail(null);
    setError('');
    setNotice(message);
    setRevision(value => value + 1);
  }

  const scope = `device:${locationId}:${eventId}`;
  const version = detail?.adjustment_version;
  const personCode = detail?.person_code;
  const effective = detail?.effective_action;
  const canCorrect = Boolean(detail && personCode && typeof version === 'number' && detail.effective_status !== 'canceled' && effective !== null);

  return <HistoryDetail title="扫码详情" onClose={onClose}>
    {notice && <p role="status" className="mt-3 text-sm">{notice}</p>}
    {error ? <div className="mt-3 flex flex-wrap items-center gap-2">
      <p role="alert" className="text-sm text-red-700">{error}</p>
      <button type="button" className={historyButtonClass} onClick={() => reload('')}>重试读取</button>
    </div> : !detail ? <p role="status" className="mt-3 text-sm">正在加载扫码详情…</p> : <>
      <dl className="mt-3 space-y-2 text-sm">
        <div><dt className="font-medium">设备原始动作</dt><dd>{scanActionLabel(detail.action)}</dd></div>
        <div><dt className="font-medium">当前有效动作</dt><dd>{effective ? scanActionLabel(effective) : '无（扫码已取消）'}</dd></div>
        <div><dt className="font-medium">扫码时间</dt><dd><HistoryTime value={detail.received_at} /></dd></div>
        {detail.mail_job && <div><dt className="font-medium">邮件动作快照</dt><dd>{scanActionLabel(detail.mail_job.action)}</dd></div>}
      </dl>
      {manager && detail.adjustment && <AdjustmentEvidence evidence={detail.adjustment} />}
      {manager && (canCorrect || attempts.has(scope)) && <ScanAdjustmentForm label="保存更正"
        exclude={effective === 'entry' || effective === 'exit' ? effective : undefined}
        enabled={writable && canCorrect} attempts={attempts} scope={scope}
        prepare={(fields, key) => !personCode || version === undefined ? '此扫码无法更正。' : () => api.replaceScanAction(token, eventId, {
          ...fields, location_id: locationId, person_code: personCode, expected_version: version,
        }, key)}
        onSaved={() => { reload('已保存更正。'); onHistoryChanged(); }}
        onRejected={(failure) => {
          if (failure.status === 401) onSessionExpired();
          else if (isHistoryDenied(failure)) {
            setDetail(null);
            setError('当前扫码无法访问。');
            onHistoryChanged();
          } else if (failure.code === 'SCAN_ADJUSTMENT_VERSION_CONFLICT' || failure.code === 'SCAN_ADJUSTMENT_TARGET_CANCELED') {
            reload(failure.code === 'SCAN_ADJUSTMENT_VERSION_CONFLICT' ? '此扫码已更新，请核对最新动作后重新填写。' : '此扫码已取消。');
            onHistoryChanged();
          }
        }} />}
      {manager && canCorrect && !writable && <p className="mt-3 text-sm">当前订阅只允许查看历史。</p>}
    </>}
  </HistoryDetail>;
}
