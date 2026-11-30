import { readFileSync } from 'node:fs';

const smokeKey = 'active.operator';
const keys = ['active', 'suspended', 'expired'].flatMap(
  (state) => ['operator', 'tenant_manager'].map((role) => state + '.' + role),
);

export function parseStagingCredentials(input, seed) {
  let data;
  try { data = JSON.parse(input); } catch { throw new Error('Invalid private Staging credential input.'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Expected a credential object.');
  const values = Object.values(data);
  if (Object.keys(data).some((k) => !keys.includes(k)) ||
      (seed ? keys : [smokeKey]).some((k) => !Object.hasOwn(data, k)) ||
      values.some((v) => typeof v !== 'string' || v.length < 24 || v.length > 128 || !/^[!-~]+$/.test(v)) ||
      new Set(values).size !== values.length) {
    throw new Error('Supply distinct private Staging credentials for the requested fixture roles.');
  }
  return seed ? data : { [smokeKey]: data[smokeKey] };
}

export function readStagingCredentials(seed = false) {
  if (process.stdin.isTTY) throw new Error('Redirect the private Staging credential file on stdin.');
  return parseStagingCredentials(readFileSync(0, 'utf8'), seed);
}
