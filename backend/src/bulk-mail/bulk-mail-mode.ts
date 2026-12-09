// The 50-address mock contract exercises the largest planned OCI submission.
export const BULK_MAIL_GROUP_CAPACITY = 50;

export function isBulkMailWorkspaceEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return ['local', 'test', 'ci', 'staging'].includes(env.APP_ENV ?? '');
}

export function isBulkMailMockEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isBulkMailWorkspaceEnabled(env) && (env.MAIL_PROVIDER ?? 'mock') === 'mock'
    && (env.REAL_MAIL_SEND_ENABLED ?? 'false') === 'false';
}
