BEGIN;

ALTER TABLE bulk_mail_consents ADD COLUMN staging_grant_key varchar(101);
ALTER TABLE bulk_mail_batches ADD COLUMN delivery_mode varchar(8) NOT NULL DEFAULT 'mock',
    ADD COLUMN route_key varchar(64),
    ADD CONSTRAINT bulk_mail_confirmed_route CHECK (
        (delivery_mode = 'mock' AND route_key IS NULL) OR
        (delivery_mode = 'oci' AND route_key IS NOT NULL AND route_key ~ '^[0-9a-f]{64}$')
    );
ALTER TABLE bulk_mail_attempts ADD COLUMN provider_invoked_at timestamp(3),
    ADD COLUMN rfc_message_id varchar(255), ADD COLUMN provider_message_id varchar(255),
    ADD COLUMN envelope_id varchar(512), ADD COLUMN opc_request_id varchar(512),
    ADD COLUMN error_code varchar(64);
CREATE INDEX bulk_mail_oci_invoked_idx ON bulk_mail_attempts (provider_invoked_at)
    WHERE provider_invoked_at IS NOT NULL;
CREATE INDEX bulk_mail_oci_pending_by_tenant ON bulk_mail_groups (tenant_id, batch_id)
    WHERE status IN ('oci_queued','oci_processing');

-- Rotating even an otherwise identical test grant invalidates pending batches.
CREATE TRIGGER capture_bulk_staging_grant_change AFTER UPDATE OF staging_grant_key ON bulk_mail_consents
    FOR EACH ROW WHEN (OLD.staging_grant_key IS DISTINCT FROM NEW.staging_grant_key)
    EXECUTE FUNCTION capture_bulk_mail_eligibility_loss();

-- Include independently routed groups in the existing loss and purge fences.
CREATE OR REPLACE FUNCTION latch_bulk_mail_eligibility_loss(
    p_tenant UUID, p_reason TEXT, p_actor UUID DEFAULT NULL, p_site UUID DEFAULT NULL,
    p_person UUID DEFAULT NULL, p_email TEXT DEFAULT NULL, p_missing_assignment BOOLEAN DEFAULT FALSE
) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    UPDATE bulk_mail_eligibility_fences SET version = version + 1 WHERE tenant_id = p_tenant;
    IF NOT FOUND THEN RETURN; END IF;
    WITH pending AS MATERIALIZED (
        SELECT DISTINCT batch_id FROM bulk_mail_groups WHERE tenant_id = p_tenant AND status IN ('queued','processing','oci_queued','oci_processing')
    ), affected AS MATERIALIZED (
        SELECT b.id FROM pending JOIN bulk_mail_batches b ON b.id = pending.batch_id
        WHERE b.tenant_id = p_tenant AND b.stopped_at IS NULL AND b.eligibility_loss_reason IS NULL
          AND (p_actor IS NULL OR b.actor_id = p_actor)
          AND EXISTS (SELECT 1 FROM bulk_mail_recipients r WHERE r.batch_id = b.id AND r.tenant_id = p_tenant
            AND (p_site IS NULL OR r.location_id = p_site)
            AND (p_person IS NULL OR r.person_id = p_person)
            AND (p_email IS NULL OR bulk_mail_address_key(r.email) = bulk_mail_address_key(p_email))
            AND (NOT p_missing_assignment OR NOT EXISTS (
                SELECT 1 FROM operator_location_assignments a WHERE
                  (a.tenant_id, a.operator_id, a.location_id) = (b.tenant_id, b.actor_id, r.location_id)
            )))
        ORDER BY b.id FOR UPDATE OF b
    )
    UPDATE bulk_mail_batches b SET eligibility_loss_reason = p_reason
    FROM affected WHERE b.id = affected.id;
END;
$$;

CREATE OR REPLACE FUNCTION bulk_mail_family_safe(p_tenant uuid, p_batch uuid, retiring boolean)
RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT EXISTS (SELECT FROM bulk_mail_recipients WHERE (tenant_id, batch_id) = (p_tenant, p_batch))
    AND NOT EXISTS (
        SELECT FROM bulk_mail_groups g
        CROSS JOIN LATERAL (SELECT EXISTS (SELECT FROM bulk_mail_recipients r
            WHERE (r.tenant_id, r.group_id) = (g.tenant_id, g.id)) AS has_recipients) snapshots
        WHERE (g.tenant_id, g.batch_id) = (p_tenant, p_batch) AND (
            -- Only a regrouped origin has moved all its snapshots to other groups.
            (g.status = 'regrouped' AND snapshots.has_recipients)
            OR (g.status <> 'regrouped' AND NOT snapshots.has_recipients)
            OR NOT (
                (retiring AND g.status IN ('queued','oci_queued') AND g.claimed_at IS NULL)
                OR (g.scheduled_at IS NULL AND (
                    g.status IN ('stopped', 'canceled')
                    OR (g.status = 'regrouped' AND EXISTS (
                        SELECT FROM bulk_mail_attempts a WHERE (a.tenant_id, a.group_id) = (g.tenant_id, g.id)
                          AND a.status = 'temporary_rejection'))
                    OR EXISTS (SELECT FROM bulk_mail_attempts a
                        WHERE (a.tenant_id, a.group_id) = (g.tenant_id, g.id) AND (
                            (g.status IN ('accepted', 'partial', 'suppressed', 'delivery_unknown') AND a.status = g.status)
                            OR (g.status = 'failed' AND a.status IN ('temporary_rejection', 'permanent_rejection'))
                        ))
                ))
            )
            OR EXISTS (SELECT FROM bulk_mail_attempts a
                WHERE (a.tenant_id, a.group_id) = (g.tenant_id, g.id) AND (
                    a.completed_at IS NULL
                    OR (g.status = 'regrouped' AND (a.status NOT IN ('temporary_rejection', 'deferred')
                        OR a.accepted_count <> 0 OR a.suppressed_count <> 0))
                    OR NOT (
                        a.status IN ('not_submitted', 'deferred')
                        OR (a.status IN ('accepted', 'partial', 'suppressed', 'delivery_unknown',
                            'temporary_rejection', 'permanent_rejection') AND a.provider_call_closed_at IS NOT NULL)
                    )
                ))
        )
    )
$$;

COMMIT;
