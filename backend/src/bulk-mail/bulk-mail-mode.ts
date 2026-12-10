import { parseMailProviderConfig } from '../mail-jobs/mail-provider.config';

// Both channels partition independent groups at the maximum OCI Bcc size.
export const BULK_MAIL_GROUP_CAPACITY = 50;

export function isBulkMailWorkspaceEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return ['local', 'test', 'ci', 'staging'].includes(env.APP_ENV ?? '');
}

export function isBulkMailMockEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!isBulkMailWorkspaceEnabled(env)) return false;
  try { return parseMailProviderConfig(env).kind === 'mock'; } catch { return false; }
}
