import { ApiError } from '../api/client';

const messages = new Map<string, string>([
  ['NETWORK_ERROR', 'サーバーに接続できませんでした。通信環境を確認して、もう一度お試しください。'],
  ['PASSWORD_CHANGE_REQUIRED', 'パスワードを変更してから操作してください。'],
  ['INITIAL_PASSWORD_CHANGE_NOT_REQUIRED', '初回パスワードの変更は不要です。もう一度ログインしてください。'],
  ['ROLE_FORBIDDEN', 'この操作を行う権限がありません。'],
  ['PERSON_MAPPING_NOT_FOUND', '生徒が見つからないか、アクセス権限がありません。'],
  ['PERSON_ALREADY_ACTIVE', 'この生徒の登録はすでに有効です。'],
  ['PERSON_ALREADY_INACTIVE', 'この生徒の登録はすでに停止中です。'],
  ['PERSON_DELETION_ALREADY_SCHEDULED', 'この生徒の登録はすでに削除予定です。'],
  ['PERSON_CODE_GENERATION_EXHAUSTED', '生徒コードを発行できませんでした。もう一度お試しください。'],
  ['LOCATION_CODE_GENERATION_EXHAUSTED', '教室コードを発行できませんでした。もう一度お試しください。'],
  ['LOCATION_NOT_FOUND', '教室が見つからないか、アクセス権限がありません。'],
  ['LOCATION_INACTIVE', '停止中の教室ではこの操作はできません。'],
  ['LOCATION_ALREADY_ACTIVE', 'この教室はすでに有効です。'],
  ['LOCATION_ALREADY_INACTIVE', 'この教室はすでに停止中です。'],
  ['LOCATION_DELETION_ALREADY_SCHEDULED', 'この教室はすでに削除予定です。'],
  ['LOCATION_LIMIT_REACHED', '登録できる教室数の上限に達しました。'],
  ['LOCATION_NAME_CONFLICT', 'この教室名はすでに使われています。別の名前を入力してください。'],
  ['DELETION_RESTORE_EXPIRED', '14日間の復元期限を過ぎたため、復元できません。'],
  ['ASSIGNABLE_LOCATION_NOT_FOUND', '割り当てられない教室があります。教室一覧を更新してください。'],
  ['DUPLICATE_LOCATION_ASSIGNMENT', '同じ教室を複数回割り当てることはできません。'],
  ['OPERATOR_LOCATION_ASSIGNMENT_NOT_FOUND', '教室の割り当てが見つかりません。'],
  ['MANAGED_OPERATOR_NOT_FOUND', 'オペレーターが見つからないか、アクセス権限がありません。'],
  ['USER_USERNAME_CONFLICT', 'このユーザー名はすでに使われています。'],
  ['USER_EMAIL_CONFLICT', 'このメールアドレスはすでに使われています。'],
  ['USER_IDENTITY_CONFLICT', 'このユーザー名またはメールアドレスはすでに使われています。'],
  ['USERNAME_RESERVED', 'このユーザー名は使用できません。別の名前を入力してください。'],
]);

export function managementError(cause: unknown, fallback = '操作に失敗しました。もう一度お試しください。') {
  if (!(cause instanceof ApiError)) return fallback;
  const message = cause.code && messages.get(cause.code);
  if (message) return message;
  switch (cause.status) {
    case 400: return '入力内容を確認してください。';
    case 401: return 'ログインの有効期限が切れました。もう一度ログインしてください。';
    case 403: return 'この操作を行う権限がありません。';
    case 404: return '対象が見つからないか、アクセス権限がありません。';
    case 409: return '最新の状態を確認して、もう一度お試しください。';
    default: return fallback;
  }
}
