import type { PlatformAuditItem } from '../../../src/api/client';

export const platformActions = new Map([
  ['platform.admin.bootstrap', '管理者の初期登録'],
  ['platform.admin.disable', '管理者の無効化'],
  ['platform.admin.recover', '管理者の復旧'],
  ['platform.admin.rotate', '管理者のパスワード変更'],
  ['platform.auth.login', 'ログイン'],
  ['platform.auth.refresh', 'ログイン状態の更新'],
  ['platform.audit.query', '操作履歴の閲覧'],
  ['platform.tenant.create', 'テナントの作成'],
  ['platform.subscription.update', '契約の変更'],
  ['platform.location_limit.update', '拠点数の上限変更'],
  ['platform.tenant.delete', 'テナントの削除'],
  ['platform.tenant.restore', 'テナントの復元'],
  ['platform.tenant.purge', 'テナントの完全削除'],
  ['platform.tenant.purged', 'テナントの完全削除完了'],
  ['platform.tenant.staging_delete', '検証環境のテナント削除'],
  ['platform.tenant.staging_delete_started', '検証環境のテナント削除開始'],
  ['platform.tenant.staging_deleted', '検証環境のテナント削除完了'],
  ['platform.record_retention.run', '保存期間を過ぎた記録の削除'],
]);

export const platformResources = new Map([
  ['platform_admin', '管理者'], ['platform_session', 'ログイン状態'],
  ['platform_audit_log', '操作履歴'], ['tenant', 'テナント'],
  ['subscription', '契約'], ['retention', '保存期間'],
]);

const reasons = new Map([
  ['RATE_LIMITED', '試行回数の上限に到達'], ['LOGIN_FAILED', 'ログイン失敗'],
  ['REVOKED_OR_REPLAYED', 'ログイン情報が無効または使用済み'],
  ['TRANSACTION_ROLLED_BACK', '変更の取り消し'], ['TRANSACTION_FAILED', '処理失敗'],
  ['ALREADY_PENDING', '削除予約済み'], ['DELETE_STARTED', '削除開始'],
  ['CLEANUP_RETRY_PENDING', '削除の再試行待ち'], ['CLEANUP_PENDING', '削除待ち'],
  ['DELETED', '削除済み'], ['RESTORED', '復元済み'], ['PURGE_DUE', '復元期限の経過'],
  ['TENANT_PURGE_BULK_MAIL_UNSAFE', '一斉メールの処理状況により削除を保留'],
  ['PLATFORM_DELETE_PASSWORD_INVALID', '管理者パスワードの不一致'],
  ['PLATFORM_DELETE_SESSION_INVALID', 'ログインの有効期限切れ'],
  ['PLATFORM_RESTORE_SESSION_INVALID', 'ログインの有効期限切れ'],
  ['PLATFORM_TENANT_ACTIVE_SUBSCRIPTION', '契約が有効なため削除不可'],
  ['PLATFORM_TENANT_NOT_PENDING_DELETE', '削除予約なし'],
  ['PLATFORM_TENANT_RESTORE_EXPIRED', '復元期限切れ'],
  ['PLATFORM_TENANT_RESTORE_STATE_INVALID', '復元できない状態'],
  ['PLATFORM_TENANT_NOT_FOUND', 'テナントが見つかりません'],
  ['PLATFORM_TENANT_PENDING_DELETE', 'テナントの削除待ち'],
  ['PLATFORM_VERSION_CONFLICT', '別の操作による更新'],
  ['LOCATION_LIMIT_BELOW_CURRENT_USAGE', '上限が現在の拠点数を下回っています'],
]);

const counts = new Map([
  ['users', 'ユーザー'], ['locations', '拠点'], ['people', '利用者'], ['devices', '端末'],
  ['subscriptions', '契約'], ['assignments', '拠点権限'], ['sessions', 'ログイン記録'],
  ['scan_events', 'スキャン履歴'], ['scan_adjustments', '入退室記録の訂正・手動登録'],
  ['mail_jobs', 'メール送信'], ['attempts', '送信試行'], ['bulk_attempts', '一斉メール送信試行'],
  ['bulk_recipients', '一斉メール宛先'], ['bulk_groups', '送信グループ'], ['bulk_batches', '一斉メール'],
  ['bulk_consents', '配信同意'], ['bulk_opt_outs', '配信停止'],
  ['audit_logs', 'テナントの操作履歴'], ['platform_audit_logs', 'プラットフォームの操作履歴'],
  ['scan_families', 'スキャン関連記録'], ['bulk_families', '一斉メール関連記録'],
  ['missing_adjustments', '入退室の手動登録'], ['business_audits', 'テナントの操作履歴'],
  ['platform_audits', 'プラットフォームの操作履歴'], ['blocked', '保留'], ['failed', '失敗'],
  ['scan_backlog', '未処理のスキャン記録'], ['bulk_backlog', '未処理の一斉メール記録'],
]);

export function targetTenantLabel(item: PlatformAuditItem) {
  if (!item.target_tenant) {
    if (item.action === 'platform.tenant.staging_deleted') return '削除済みテナント';
    return item.target_tenant_id ? 'テナント情報なし' : '—';
  }
  const { tenant_code, name, status } = item.target_tenant;
  if (status === 'purged') return `${tenant_code}・削除済みテナント`;
  return `${tenant_code}・${name.replace(/\[redacted(?:-email|-token)?\]/g, '非表示')}`;
}

export function platformDetails(metadata: PlatformAuditItem['metadata']) {
  const details: string[] = [];
  const { environment, reason, counts: totals } = metadata;
  if (environment === 'production') details.push('本番環境');
  if (environment === 'staging') details.push('検証環境');
  if (typeof reason === 'string') details.push(reasons.get(reason) ?? '理由不明');
  if (totals && typeof totals === 'object' && !Array.isArray(totals)) {
    for (const [key, value] of Object.entries(totals)) {
      const label = counts.get(key);
      if (label && typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
        details.push(`${label} ${value}件`);
      }
    }
  }
  return details.join('・') || '詳細情報はありません。';
}
