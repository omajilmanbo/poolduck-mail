import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from 'pg';
import {
  parseStagingBulkScope, readStagingBulkConfig, stagingBulkScopeKey,
} from '../dist/bulk-mail/staging-bulk-config.js';

class AccessError extends Error {}

async function eligibility(db, scope, prefix) {
  const { tenantId, actorId, locationId, recipients } = scope;
  const actor = await db.query(`SELECT EXISTS (
    SELECT FROM tenants t
    JOIN subscriptions s ON s.tenant_id = t.id
    JOIN users u ON u.tenant_id = t.id AND u.id = $2
    JOIN locations l ON l.tenant_id = t.id AND l.id = $3
    WHERE t.id = $1 AND t.status = 'active' AND t.deleted_at IS NULL
      AND s.status IN ('trial','active') AND s.start_at <= (statement_timestamp() AT TIME ZONE 'UTC')
      AND s.end_at > (statement_timestamp() AT TIME ZONE 'UTC')
      AND u.status = 'active' AND NOT u.must_change_password AND l.status = 'active' AND l.deleted_at IS NULL
      AND (u.role = 'tenant_manager' OR (u.role = 'operator' AND EXISTS (
        SELECT FROM operator_location_assignments a
        WHERE (a.tenant_id,a.location_id,a.operator_id) = (t.id,l.id,u.id)
      )))
  ) AS allowed`, [tenantId, actorId, locationId]);
  const { rows } = await db.query(`SELECT
    (p.id IS NOT NULL AND p.email = target.email AND p.status = 'active' AND p.deleted_at IS NULL) AS mapping_matches,
    EXISTS (SELECT FROM bulk_mail_opt_outs o WHERE o.tenant_id = $1
      AND bulk_mail_address_key(o.email) = bulk_mail_address_key(target.email)) AS opted_out,
    (c.person_id IS NOT NULL) AS has_consent,
    (c.location_id = $2 AND c.email = bulk_mail_address_key(target.email)) AS consent_matches,
    c.staging_grant_key
    FROM unnest($3::uuid[], $4::text[]) target(person_id, email)
    LEFT JOIN person_mappings p ON (p.tenant_id,p.location_id,p.id) = ($1,$2,target.person_id)
    LEFT JOIN bulk_mail_consents c ON (c.tenant_id,c.person_id) = ($1,target.person_id)`,
  [tenantId, locationId, recipients.map(r => r.personId), recipients.map(r => r.email)]);
  const generations = new Set(rows.map(r => r.staging_grant_key));
  const owned = rows.filter(r => r.consent_matches && typeof r.staging_grant_key === 'string'
    && r.staging_grant_key.startsWith(prefix)
    && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(r.staging_grant_key.slice(prefix.length)));
  const counts = {
    actor_authorized: actor.rows[0].allowed,
    matching_active_mappings: rows.filter(r => r.mapping_matches).length,
    opted_out: rows.filter(r => r.opted_out).length,
    existing_consents: rows.filter(r => r.has_consent).length,
    owned_consents: owned.length,
  };
  return {
    ...counts,
    eligible: counts.actor_authorized && counts.matching_active_mappings === 2 && counts.opted_out === 0,
    paired: owned.length === 2 && generations.size === 1,
  };
}

async function revoke(db, scope, prefix) {
  const { tenantId, actorId, locationId, recipients } = scope;
  const removed = await db.query(`DELETE FROM bulk_mail_consents WHERE tenant_id = $1 AND location_id = $2
    AND person_id = ANY($3::uuid[]) AND left(staging_grant_key,length($4)) = $4`,
  [tenantId, locationId, recipients.map(r => r.personId), prefix]);
  if (!removed.rowCount) return { removed_consents: 0, stopped_groups: 0 };

  // Consent withdrawal uses the existing eligibility fence. Lock pending batch
  // roots in worker order and keep in-flight attempts available for settlement.
  const { rows } = await db.query(`SELECT b.id FROM bulk_mail_batches b
    WHERE b.tenant_id = $1 AND b.actor_id = $2 AND b.delivery_mode = 'oci'
      AND EXISTS (SELECT FROM bulk_mail_recipients r WHERE (r.tenant_id,r.batch_id) = (b.tenant_id,b.id)
        AND r.location_id = $3 AND r.person_id = ANY($4::uuid[]))
      AND EXISTS (SELECT FROM bulk_mail_groups g WHERE (g.tenant_id,g.batch_id) = (b.tenant_id,b.id)
        AND g.status IN ('oci_queued','oci_processing'))
    ORDER BY b.id FOR UPDATE OF b`,
  [tenantId, actorId, locationId, recipients.map(r => r.personId)]);
  const ids = rows.map(r => r.id);
  await db.query(`UPDATE bulk_mail_batches SET stopped_at = statement_timestamp() AT TIME ZONE 'UTC'
    WHERE tenant_id = $1 AND id = ANY($2::uuid[]) AND stopped_at IS NULL`, [tenantId, ids]);
  const stopped = await db.query(`UPDATE bulk_mail_groups SET status = 'stopped', scheduled_at = NULL
    WHERE tenant_id = $1 AND batch_id = ANY($2::uuid[]) AND status = 'oci_queued'`, [tenantId, ids]);
  return { removed_consents: removed.rowCount, stopped_groups: stopped.rowCount };
}

async function examine(db, scope, configured, workerEnabled, action) {
  const prefix = stagingBulkScopeKey(scope) + ':';
  if (action !== 'check') {
    // Serialize concurrent scope registration and teardown for one tenant.
    await db.query('SELECT id FROM tenants WHERE id = $1 FOR UPDATE', [scope.tenantId]);
  }
  if (action === 'revoke') return revoke(db, scope, prefix);
  let state = await eligibility(db, scope, prefix);
  if (action === 'grant') {
    if (!state.eligible) throw new AccessError('SCOPE_INELIGIBLE');
    if (state.existing_consents && !state.paired) throw new AccessError('EXISTING_CONSENT_CONFLICT');
    if (!state.paired) {
      const key = prefix + randomUUID();
      await db.query(`INSERT INTO bulk_mail_consents (tenant_id,location_id,person_id,email,staging_grant_key)
        SELECT $1,$2,person_id,bulk_mail_address_key(email),$5
        FROM unnest($3::uuid[], $4::text[]) target(person_id,email)`,
      [scope.tenantId, scope.locationId, scope.recipients.map(r => r.personId), scope.recipients.map(r => r.email), key]);
      state = await eligibility(db, scope, prefix);
      if (!state.paired || !state.eligible) throw new AccessError('SCOPE_INELIGIBLE');
    }
  }
  const usage = await db.query(`SELECT
    (SELECT count(*)::int FROM bulk_mail_groups WHERE status = 'oci_queued') AS pending_real_groups,
    (SELECT count(*)::int FROM bulk_mail_groups WHERE status = 'oci_processing') AS in_flight_real_groups,
    (SELECT count(*)::int FROM bulk_mail_attempts WHERE provider_invoked_at IS NOT NULL) AS real_call_reservations`);
  return { ...state, ...usage.rows[0], route_configured: configured, processor_enabled: workerEnabled,
    ready: Boolean(configured && workerEnabled && state.eligible && state.paired) };
}

export async function runStagingBulkAccess(db, action, env) {
  if (!['check', 'grant', 'revoke'].includes(action)) throw new AccessError('INVALID_ACTION');
  if (env.APP_ENV !== 'staging') throw new AccessError('STAGING_REQUIRED');
  const scope = parseStagingBulkScope(env.STAGING_BULK_OCI_SCOPE);
  let configured = false;
  if (action !== 'revoke') {
    if ((env.MAIL_PROVIDER ?? 'mock') !== 'mock' || (env.REAL_MAIL_SEND_ENABLED ?? 'false') !== 'false') {
      throw new AccessError('SCAN_MOCK_REQUIRED');
    }
    configured = Boolean(readStagingBulkConfig(env));
  }
  for (let retry = 0; ; retry++) {
    await db.query(action === 'check' ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN ISOLATION LEVEL SERIALIZABLE');
    try {
      await db.query("SET LOCAL search_path TO pg_catalog, public");
      const summary = await examine(db, scope, configured, env.MAIL_JOB_PROCESSOR_ENABLED !== 'false', action);
      await db.query('COMMIT');
      return summary;
    } catch (error) {
      await db.query('ROLLBACK');
      if (retry < 2 && ['40001', '40P01', '23505'].includes(error.code)) continue;
      throw error;
    }
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  let client;
  try {
    if (process.argv.length !== 3 || !['check','grant','revoke'].includes(process.argv[2])) throw new AccessError('INVALID_ACTION');
    if (process.env.APP_ENV !== 'staging' || !process.env.DATABASE_URL) throw new AccessError('STAGING_DATABASE_REQUIRED');
    client = new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 10_000 });
    await client.connect();
    console.log(JSON.stringify(await runStagingBulkAccess(client, process.argv[2], process.env)));
  } catch (error) {
    // Driver diagnostics and parser inputs can contain private addresses and IDs.
    console.error(JSON.stringify({ error: error instanceof AccessError ? error.message : 'BULK_ACCESS_UNAVAILABLE' }));
    process.exitCode = 1;
  } finally {
    if (client) await client.end();
  }
}
