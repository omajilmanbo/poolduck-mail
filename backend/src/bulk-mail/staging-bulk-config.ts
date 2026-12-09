import { createHash } from 'node:crypto';
import { isEmail, isUUID } from 'class-validator';
import { parseMailProviderConfig, parseOciIdentity } from '../mail-jobs/mail-provider.config';

export type StagingBulkScope = {
  tenantId: string; actorId: string; locationId: string; recipients: { personId: string; email: string }[];
};
export type StagingBulkConfig = StagingBulkScope & {
  routeKey: string; maxMessageBytes: number; oci: ReturnType<typeof parseOciIdentity>;
};

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function invalidScope(): never { throw new Error('STAGING_BULK_SCOPE_INVALID'); }
function uuid(value: unknown): string {
  return typeof value === 'string' && isUUID(value) ? value.toLowerCase() : invalidScope();
}

export function parseStagingBulkScope(json: string | undefined): StagingBulkScope {
  let value;
  try { value = JSON.parse(json ?? ''); } catch { return invalidScope(); }
  if (!value || !Array.isArray(value.recipients) || value.recipients.length !== 2) return invalidScope();
  const recipients = value.recipients.map((p: { personId?: unknown; email?: unknown } | null) => {
    if (!p || typeof p.email !== 'string' || !isEmail(p.email, { allow_utf8_local_part: false })
      || /[\s*<>,;:"\\]/u.test(p.email)) return invalidScope();
    return { personId: uuid(p.personId), email: p.email };
  });
  const [a, b] = recipients;
  if (a.personId === b.personId || a.email.toLowerCase() === b.email.toLowerCase()) return invalidScope();
  recipients.sort((a: {personId: string}, b: {personId: string}) => a.personId.localeCompare(b.personId));
  return { tenantId: uuid(value.tenantId), actorId: uuid(value.actorId), locationId: uuid(value.locationId), recipients };
}

export function stagingBulkScopeKey(scope: StagingBulkScope) {
  return digest([scope.tenantId, scope.actorId, scope.locationId,
    scope.recipients.map(p => [p.personId, p.email]).sort()]);
}

export function stagingBulkScanConfig(env: NodeJS.ProcessEnv) {
  const scan = parseMailProviderConfig(env);
  if (scan.kind === 'mock' && (env.REAL_MAIL_SEND_ENABLED ?? 'false') !== 'false') {
    throw new Error('STAGING_BULK_MODE_INVALID');
  }
  return scan;
}

export function readStagingBulkConfig(env: NodeJS.ProcessEnv = process.env): StagingBulkConfig | null {
  const enabled = env.STAGING_BULK_OCI_ENABLED;
  if (enabled === undefined || enabled === 'false') return null;
  if (enabled !== 'true' || env.APP_ENV !== 'staging' || env.NODE_ENV === 'test'
    || (env.CI && env.CI !== 'false') || !env.MAIL_PROVIDER || !env.REAL_MAIL_SEND_ENABLED) {
    throw new Error('STAGING_BULK_MODE_INVALID');
  }
  const scope = parseStagingBulkScope(env.STAGING_BULK_OCI_SCOPE);
  const scan = stagingBulkScanConfig(env);
  const oci = scan.kind === 'mock' ? parseOciIdentity(env) : scan;
  const maxMessageBytes = Number(env.STAGING_BULK_OCI_MAX_MESSAGE_BYTES);
  if (!Number.isSafeInteger(maxMessageBytes) || maxMessageBytes < 1) throw new Error('STAGING_BULK_SIZE_INVALID');
  return { ...scope, oci, maxMessageBytes, routeKey: digest([stagingBulkScopeKey(scope), oci, maxMessageBytes]) };
}

export function stagingBulkRouteKey(config: StagingBulkConfig, grantKey: string | null): string | null {
  if (!grantKey || grantKey.length !== 101 || !grantKey.startsWith(stagingBulkScopeKey(config) + ':')
    || !isUUID(grantKey.slice(65))) return null;
  return digest([config.routeKey, grantKey]);
}

export function matchesStagingBulkSelection(config: StagingBulkConfig, selection: {
  tenantId: string; actorId: string; subject: string; people: {personId: string; locationId: string; email: string}[];
}): boolean {
  return selection.tenantId === config.tenantId && selection.actorId === config.actorId
    && selection.subject.startsWith('[POOLDUCK TEST]') && !selection.subject.includes('\0')
    && !/[\r\n\u2028\u2029]/u.test(selection.subject)
    && selection.people.length >= 1 && selection.people.length <= 2
    && new Set(selection.people.map(p => p.personId)).size === selection.people.length
    && selection.people.every(p => p.locationId === config.locationId
      && config.recipients.some(r => r.personId === p.personId && r.email === p.email));
}
