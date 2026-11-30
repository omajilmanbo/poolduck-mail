import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

export function localPostgresUrl(source) {
  assert(URL.canParse(source), 'DATABASE_URL must be a valid PostgreSQL URL');
  const input = new URL(source);
  assert(['postgres:', 'postgresql:'].includes(input.protocol), 'PostgreSQL URL required');
  assert(['localhost', '127.0.0.1'].includes(input.hostname), 'Local PostgreSQL only');
  assert(input.port !== '0', 'PostgreSQL port must be between 1 and 65535');
  const parameters = input.searchParams;
  assert(parameters.size === 0 || (parameters.size === 1 && parameters.get('schema') === 'public'),
    'DATABASE_URL accepts only the optional schema=public parameter');

  const local = new URL('postgresql://127.0.0.1:5432');
  local.port = input.port || '5432';
  local.username = input.username;
  local.password = input.password;
  local.pathname = input.pathname;
  return local;
}

export function syntheticSeedDatabaseUrls(source) {
  const adminUrl = localPostgresUrl(source);
  adminUrl.pathname = '/postgres';
  const databaseName = `poolduck_seed_test_${randomUUID().replaceAll('-', '')}`;
  const databaseUrl = new URL(adminUrl);
  databaseUrl.pathname = `/${databaseName}`;
  return { adminUrl, databaseName, databaseUrl };
}
