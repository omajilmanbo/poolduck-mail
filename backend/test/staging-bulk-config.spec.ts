import { randomUUID } from 'node:crypto';
import { parseMailProviderConfig } from '../src/mail-jobs/mail-provider.config';
import { matchesStagingBulkSelection, parseStagingBulkScope, readStagingBulkConfig,
  stagingBulkRouteKey, stagingBulkScopeKey } from '../src/bulk-mail/staging-bulk-config';

const address = () => randomUUID() + '@example.invalid';
const scope = { tenantId: randomUUID(), actorId: randomUUID(), locationId: randomUUID(),
  recipients: [{ personId: randomUUID(), email: address() }, { personId: randomUUID(), email: address() }] };
const env = { APP_ENV: 'staging', MAIL_PROVIDER: 'mock', REAL_MAIL_SEND_ENABLED: 'false',
  STAGING_BULK_OCI_ENABLED: 'true', STAGING_BULK_OCI_SCOPE: JSON.stringify(scope),
  STAGING_BULK_OCI_MAX_MESSAGE_BYTES: '100000', OCI_EMAIL_REGION: 'ap-tokyo-1',
  OCI_EMAIL_SENDER_COMPARTMENT_ID: 'ocid1.compartment.oc1..synthetic',
  OCI_EMAIL_FROM_ADDRESS: address(), OCI_EMAIL_MESSAGE_ID_DOMAIN: 'example.invalid' };

describe('standing Staging group configuration', () => {
  it('keeps the same private group route under either valid Staging scan provider', () => {
    expect(readStagingBulkConfig({})).toBeNull();
    expect(readStagingBulkConfig(env)?.tenantId).toBe(scope.tenantId);
    const scanOci = { ...env, MAIL_PROVIDER: 'oci_email_delivery_https', REAL_MAIL_SEND_ENABLED: 'true' };
    expect(parseMailProviderConfig(scanOci).kind).toBe('oci_email_delivery_https');
    expect(readStagingBulkConfig(scanOci)).toEqual(readStagingBulkConfig(env));
    for (const override of [{ APP_ENV: 'production' }, { APP_ENV: 'local' }, { CI: 'true' },
      { NODE_ENV: 'test' }, { MAIL_PROVIDER: 'oci_email_delivery_https' }, { REAL_MAIL_SEND_ENABLED: 'true' },
      { STAGING_BULK_OCI_ENABLED: 'maybe' }, { STAGING_BULK_OCI_MAX_MESSAGE_BYTES: '0' },
      { STAGING_BULK_OCI_MAX_MESSAGE_BYTES: 'NaN' }]) {
      expect(() => readStagingBulkConfig({ ...env, ...override })).toThrow();
    }
  });
  it('validates two distinct explicit mailbox mappings without exposing the input', () => {
    for (const recipients of [[], [scope.recipients[0]], [scope.recipients[0], scope.recipients[0]],
      [scope.recipients[0], { ...scope.recipients[1], email: scope.recipients[0].email.toUpperCase() }],
      [scope.recipients[0], { ...scope.recipients[1], email: address() + ',' + address() }]]) {
      expect(() => parseStagingBulkScope(JSON.stringify({ ...scope, recipients }))).toThrow('STAGING_BULK_SCOPE_INVALID');
    }
  });
  it('binds the route to the private scope, sending identity and current consent generation', () => {
    const config = readStagingBulkConfig(env)!;
    const key = stagingBulkScopeKey(config) + ':' + randomUUID();
    const binding = stagingBulkRouteKey(config, key);
    expect(binding).toMatch(/^[0-9a-f]{64}$/);
    expect(stagingBulkRouteKey(config, null)).toBeNull();
    expect(stagingBulkRouteKey(config, 'invalid:' + randomUUID())).toBeNull();
    expect(stagingBulkRouteKey(config, stagingBulkScopeKey(config) + ':' + randomUUID())).not.toBe(binding);
    const changed = readStagingBulkConfig({ ...env, OCI_EMAIL_FROM_ADDRESS: address() })!;
    expect(stagingBulkRouteKey(changed, key)).not.toBe(binding);
  });
  it('matches one or two selected people, their exact original addresses, location and actor', () => {
    const config = readStagingBulkConfig(env)!;
    const people = scope.recipients.map(p => ({ ...p, locationId: scope.locationId }));
    const selection = { ...scope, subject: '[POOLDUCK TEST] Synthetic', people };
    expect(matchesStagingBulkSelection(config, selection)).toBe(true);
    expect(matchesStagingBulkSelection(config, { ...selection, people: [people[0]] })).toBe(true);
    for (const change of [{ tenantId: randomUUID() }, { actorId: randomUUID() }, { subject: 'Synthetic' },
      { people: [] }, { people: [people[0], people[0]] }, { people: [{ ...people[0], email: people[1].email }] },
      { people: [{ ...people[0], locationId: randomUUID() }] }]) {
      expect(matchesStagingBulkSelection(config, { ...selection, ...change })).toBe(false);
    }
  });
});
