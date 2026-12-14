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
        setError('このスキャン記録は閲覧できません。');
        return;
      }
      setDetail(item);
    }).catch((failure: unknown) => {
      if (!current) return;
      if (failure instanceof ApiError && failure.status === 401) onSessionExpired();
      else setError(isHistoryDenied(failure) ? 'このスキャン記録は閲覧できません。' : 'スキャンの詳細を読み込めませんでした。もう一度お試しください。');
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

  return <HistoryDetail title="スキャンの詳細" onClose={onClose}>
    {notice && <p role="status" className="mt-3 text-sm">{notice}</p>}
    {error ? <div className="mt-3 flex flex-wrap items-center gap-2">
      <p role="alert" className="text-sm text-red-700">{error}</p>
      <button type="button" className={historyButtonClass} onClick={() => reload('')}>再読み込み</button>
    </div> : !detail ? <p role="status" className="mt-3 text-sm">スキャンの詳細を読み込んでいます…</p> : <>
      <dl className="mt-3 space-y-2 text-sm">
        <div><dt className="font-medium">スキャン時の区分</dt><dd>{scanActionLabel(detail.action)}</dd></div>
        <div><dt className="font-medium">現在の区分</dt><dd>{effective ? scanActionLabel(effective) : 'なし（スキャンをキャンセル済み）'}</dd></div>
        <div><dt className="font-medium">スキャン日時</dt><dd><HistoryTime value={detail.received_at} /></dd></div>
        {detail.mail_job && <div><dt className="font-medium">メールに記載された入退室区分</dt><dd>{scanActionLabel(detail.mail_job.action)}</dd></div>}
      </dl>
      {manager && detail.adjustment && <AdjustmentEvidence evidence={detail.adjustment} />}
      {manager && (canCorrect || attempts.has(scope)) && <ScanAdjustmentForm label="訂正を保存"
        exclude={effective === 'entry' || effective === 'exit' ? effective : undefined}
        enabled={writable && canCorrect} attempts={attempts} scope={scope}
        prepare={(fields, key) => !personCode || version === undefined ? 'このスキャン記録は訂正できません。' : () => api.replaceScanAction(token, eventId, {
          ...fields, location_id: locationId, person_code: personCode, expected_version: version,
        }, key)}
        onSaved={() => { reload('訂正を保存しました。'); onHistoryChanged(); }}
        onRejected={(failure) => {
          if (failure.status === 401) onSessionExpired();
          else if (isHistoryDenied(failure)) {
            setDetail(null);
            setError('このスキャン記録は閲覧できません。');
            onHistoryChanged();
          } else if (failure.code === 'SCAN_ADJUSTMENT_VERSION_CONFLICT' || failure.code === 'SCAN_ADJUSTMENT_TARGET_CANCELED') {
            reload(failure.code === 'SCAN_ADJUSTMENT_VERSION_CONFLICT' ? '記録が更新されました。最新の入退室区分を確認し、もう一度入力してください。' : 'このスキャンはキャンセルされました。');
            onHistoryChanged();
          }
        }} />}
      {manager && canCorrect && !writable && <p className="mt-3 text-sm">現在の契約状況では履歴の閲覧のみ可能です。</p>}
    </>}
  </HistoryDetail>;
}
