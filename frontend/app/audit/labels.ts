export const auditActionLabels = new Map([
  ['auth.login', 'ログイン'],
  ['auth.logout', 'ログアウト'],
  ['auth.refresh', 'ログイン状態の更新'],
  ['auth.initial_password_changed', '初期パスワードの変更'],
  ['auth.sessions.revoke', 'ログイン状態の解除'],
  ['scan.created', 'スキャンの登録'],
  ['scan.deduplicated', '重複スキャンの検出'],
  ['scan.cancel', 'スキャン通知の送信取り消し'],
  ['scan.action.conflict', '入退室区分の不一致'],
  ['scan.action_code.denied', '入退室コードの拒否'],
  ['scan.idempotency_key.denied', 'スキャン申請の識別エラー'],
  ['scan.unmapped', '生徒を特定できなかったスキャン'],
  ['scan.adjustment.created', '入退室記録の訂正・手動登録'],
  ['scan.export', 'スキャン履歴の出力'],
  ['mail.send', 'メール送信'],
  ['mail.delivery.unknown', 'メールの配信結果が不明'],
  ['mail.recipient.denied', '宛先への送信拒否'],
  ['mail.rate.deferred', '送信数の制限による延期'],
  ['mail.retry.scheduled', 'メール再送の予約'],
  ['mail.retry.exhausted', 'メール再送回数の上限到達'],
  ['mail.mode.denied', '送信設定の変更による送信制限'],
  ['bulk_mail.confirm', '一斉メールの送信依頼'],
  ['bulk_mail.stop', '一斉メールの送信停止'],
  ['mail.export', 'メール履歴の出力'],
  ['user.operator.created', 'オペレーターの登録'],
  ['user.operator.updated', 'オペレーターの更新'],
  ['user.operator.enabled', 'オペレーターの有効化'],
  ['user.operator.disabled', 'オペレーターの無効化'],
  ['user.operator.password_reset', 'オペレーターのパスワード再設定'],
  ['operator_location_assignment.set', 'オペレーターの教室へのアクセス権の設定'],
  ['operator_location_assignment.revoked', 'オペレーターの教室へのアクセス権の解除'],
  ['location.create', '教室の登録'],
  ['location.updated', '教室の更新'],
  ['location.reactivated', '教室の有効化'],
  ['location.deactivated', '教室の無効化'],
  ['location.code_generation_failed', '教室コードの発行失敗'],
  ['location.deletion_scheduled', '教室の削除予約'],
  ['location.restored', '教室の復元'],
  ['location.restore_expired', '教室の復元期限切れ'],
  ['location.purged', '教室の完全削除'],
  ['person_mapping.created', '生徒の登録'],
  ['person_mapping.updated', '生徒の更新'],
  ['person_mapping.reactivated', '生徒の有効化'],
  ['person_mapping.deactivated', '生徒の無効化'],
  ['person_mapping.code_generation_failed', '生徒コードの発行失敗'],
  ['person_mapping.deletion_scheduled', '生徒の削除予約'],
  ['person_mapping.restored', '生徒の復元'],
  ['person_mapping.restore_expired', '生徒の復元期限切れ'],
  ['person_mapping.purged', '生徒の完全削除'],
  ['authorization.denied', '権限不足による操作の拒否'],
  ['authorization.location.denied', '教室へのアクセス拒否'],
  ['authorization.mail_job.denied', 'メール送信処理へのアクセス拒否'],
  ['authorization.user_management.denied', 'アカウント管理操作の拒否'],
  ['authorization.operator_location_assignment.denied', 'オペレーターの教室へのアクセス権変更の拒否'],
  ['subscription.scan.denied', '契約によるスキャン制限'],
  ['subscription.mail_send.denied', '契約によるメール送信制限'],
  ['resource.mail_send.denied', '対象の状態によるメール送信制限'],
  ['audit.query', '操作履歴の閲覧'],
  ['audit.export', '操作履歴の出力'],
]);

// The audit API matches codes by substring, so these codes share a filter and label.
const auditActionAliases = new Map([
  ['mail.send.failed', 'mail.send'],
  ['location.created', 'location.create'],
]);

export function auditActionLabel(action: string) {
  const code = action.toLowerCase();
  return auditActionLabels.get(auditActionAliases.get(code) ?? code) ?? '不明な操作';
}

export const auditResultLabels = new Map([
  ['success', '成功'],
  ['failure', '失敗'],
  ['denied', '拒否'],
]);

const resourceLabels = new Map([
  ['user', 'ユーザー'], ['session', 'ログイン状態'], ['route', 'アクセス権限'],
  ['location', '教室'], ['person_mapping', '生徒'], ['operator_location_assignment', '教室のアクセス権'],
  ['scan_event', 'スキャン履歴'], ['scan_adjustment', '入退室記録の訂正・手動登録'],
  ['mail_job', 'メール送信'], ['bulk_mail_batch', '一斉メール'],
  ['subscription', '契約'], ['audit_log', '操作履歴'],
]);

const locationCode = /^[0-9A-HJKMNP-TV-Z]{8}$/;
const personCode = /^[0-9A-HJKMNP-TV-Z]{12}$/;

export function auditResourceLabel(type: string, id: string) {
  const label = resourceLabels.get(type) ?? '不明な対象';
  if ((type === 'location' && locationCode.test(id)) || (type === 'person_mapping' && personCode.test(id))) {
    return `${label} ${id}`;
  }
  return label;
}

const reasonLabels = new Map([
  ['INVALID_REFRESH_TOKEN', 'ログインの有効期限切れまたは認証エラー'],
  ['REVOKED_OR_REPLAYED', 'ログイン情報が無効または使用済み'],
  ['USER_DISABLED', 'ユーザーが無効'], ['PASSWORD_RESET', 'パスワードの再設定'],
  ['IDENTITY_CHANGED', 'ログイン情報の変更'], ['RESOURCE_NOT_SENDABLE', '送信対象が無効'],
  ['RECIPIENT_SUPPRESSED', '宛先への配信停止'],
  ['LOCATION_LIMIT_REACHED', '教室数の上限に到達'], ['OPERATOR_MISTAKE', '操作ミス'],
  ['SCAN_EVENT_NOT_FOUND', 'スキャン記録が見つかりません'],
  ['PROVIDER_RATE_LIMITED', '送信数の制限'], ['PROVIDER_FAILURE', 'メール送信エラー'],
  ['PROVIDER_TRANSIENT', '一時的な送信エラー'], ['PROVIDER_OUTCOME_UNKNOWN', '送信結果が不明'],
  ['OCI_AUTH_REJECTED', '送信サービスの認証失敗'], ['OCI_REQUEST_REJECTED', '送信サービスによる拒否'],
  ['MAIL_MODE_CHANGED', '送信設定の変更'], ['SUBSCRIPTION_NOT_SENDABLE', '契約による送信制限'],
]);

const detailLabels = new Map([
  ['entry', '入室'], ['exit', '退室'], ['replace_action', '入退室区分の訂正'],
  ['insert_missing_action', '入退室の手動登録'], ['tenant_manager', '管理者'], ['operator', 'オペレーター'],
  ['trial', 'トライアル中'], ['active', '有効'], ['expired', '期限切れ'], ['suspended', '一時停止中'],
]);

const countLabels = new Map([
  ['count', '対象件数'], ['people', '生徒数'], ['addresses', '宛先数'], ['retry_count', '再試行回数'],
  ['purged_person_count', '削除した生徒数'], ['assignment_count', '担当教室数'],
  ['added_count', '追加した教室数'], ['revoked_count', '解除した教室数'],
]);

// Only render known business values. Even sanitized metadata may contain internal identifiers.
export function auditSummary(metadata: unknown, resourceType?: string) {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return '—';
  const data = metadata as Record<string, unknown>;
  const parts: string[] = [];
  if (typeof data.location_id === 'string' && locationCode.test(data.location_id)) {
    parts.push(`教室 ${data.location_id}`);
  }
  if (typeof data.action === 'string') parts.push(detailLabels.get(data.action) ?? auditActionLabel(data.action));
  if (typeof data.result === 'string') parts.push(auditResultLabels.get(data.result) ?? '結果不明');
  if (typeof data.resource_type === 'string') parts.push(auditResourceLabel(data.resource_type, ''));
  for (const value of [data.kind, data.role]) {
    if (typeof value === 'string') parts.push(detailLabels.get(value) ?? '不明');
  }
  if (typeof data.status === 'string') {
    const subscription = (resourceType ?? data.resource_type) === 'subscription';
    if (subscription && data.status === 'active') parts.push('契約中');
    else if (subscription && data.status === 'suspended') parts.push('利用停止中');
    else parts.push(detailLabels.get(data.status) ?? '不明');
  }
  if (typeof data.reason === 'string') parts.push(reasonLabels.get(data.reason) ?? '理由不明');
  for (const [key, label] of countLabels) {
    const count = data[key];
    if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) parts.push(`${label} ${count}`);
  }
  return parts.join('・') || '—';
}
