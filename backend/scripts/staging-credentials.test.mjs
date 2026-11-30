import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { parseStagingCredentials } from './staging-credentials.mjs';

const keys = ['active', 'suspended', 'expired'].flatMap(
  (state) => ['operator', 'tenant_manager'].map((role) => state + '.' + role),
);
const credentials = () => Object.fromEntries(keys.map((key) => [key, randomBytes(32).toString('hex')]));

test('the smoke reader takes only its designated private credential', () => {
  const all = credentials();
  assert.deepEqual(parseStagingCredentials(JSON.stringify(all), false), { 'active.operator': all['active.operator'] });
  assert.deepEqual(parseStagingCredentials(JSON.stringify(all), true), all);
});

test('invalid inputs fail without disclosing their values', () => {
  const all = credentials();
  const one = { 'active.operator': all['active.operator'] };
  assert.throws(() => parseStagingCredentials(JSON.stringify(one), true));
  for (const input of ['', '{' + all['active.operator'], 'null', '[]', '{}', JSON.stringify({ ...one, extraneous: 'no' }),
    JSON.stringify({ ...one, 'active.operator': 'short' }),
    JSON.stringify({ ...all, 'active.tenant_manager': all['active.operator'] })]) {
    assert.throws(() => parseStagingCredentials(input, false), (err) => !err.message.includes(all['active.operator']));
  }
});
