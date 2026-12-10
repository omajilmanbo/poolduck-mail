BEGIN;

-- Existing confirmations and inserts by the previous application retain the
-- policy under which they were confirmed. Only new confirmations opt out.
ALTER TABLE bulk_mail_batches ADD COLUMN requires_legacy_consent boolean NOT NULL DEFAULT true;
-- Only populated on new snapshots when JavaScript's previous address key
-- differs from PostgreSQL's. Either spelling can withdraw this recipient.
ALTER TABLE bulk_mail_recipients ADD COLUMN opt_out_alias_key text;

-- Install the trigger before backfilling. Its table lock covers both steps:
-- even a tenant created during the upgrade will have its own fence before
-- any confirmation or opt-out can commit. Purged tombstones stay empty.
CREATE FUNCTION register_bulk_mail_tenant_fence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO bulk_mail_eligibility_fences (tenant_id, version) VALUES (NEW.id, 0);
    RETURN NULL;
END;
$$;
CREATE TRIGGER register_bulk_mail_tenant_fence AFTER INSERT ON tenants
    FOR EACH ROW WHEN (NEW.status NOT IN ('purged', 'staging_deleting'))
    EXECUTE FUNCTION register_bulk_mail_tenant_fence();
INSERT INTO bulk_mail_eligibility_fences (tenant_id, version)
    SELECT id, 0 FROM tenants WHERE status NOT IN ('purged', 'staging_deleting')
    ON CONFLICT (tenant_id) DO NOTHING;
DROP TRIGGER register_bulk_mail_tenant ON bulk_mail_consents;
DROP FUNCTION register_bulk_mail_tenant();

CREATE OR REPLACE FUNCTION fence_bulk_mail_confirmation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    UPDATE bulk_mail_eligibility_fences SET version = version + 1 WHERE tenant_id = NEW.tenant_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'BULK_MAIL_FENCE_MISSING' USING ERRCODE = 'check_violation'; END IF;
    RETURN NEW;
END;
$$;

-- All pending batches are fenced on an address opt-out or scope loss. The
-- retained mapping-specific consent triggers still protect older batches,
-- including any created after a rollback to the previous application.
CREATE OR REPLACE FUNCTION latch_bulk_mail_eligibility_loss(
    p_tenant UUID, p_reason TEXT, p_actor UUID DEFAULT NULL, p_site UUID DEFAULT NULL,
    p_person UUID DEFAULT NULL, p_email TEXT DEFAULT NULL, p_missing_assignment BOOLEAN DEFAULT FALSE
) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    UPDATE bulk_mail_eligibility_fences SET version = version + 1 WHERE tenant_id = p_tenant;
    IF NOT FOUND THEN RETURN; END IF;
    WITH pending AS MATERIALIZED (
        SELECT DISTINCT batch_id FROM bulk_mail_groups WHERE tenant_id = p_tenant AND status IN ('queued','processing','oci_queued','oci_processing','global_oci_queued','global_oci_processing')
    ), affected AS MATERIALIZED (
        SELECT b.id FROM pending JOIN bulk_mail_batches b ON b.id = pending.batch_id
        WHERE b.tenant_id = p_tenant AND b.stopped_at IS NULL AND b.eligibility_loss_reason IS NULL
          AND (p_reason <> 'consent_revoked' OR b.requires_legacy_consent)
          AND (p_actor IS NULL OR b.actor_id = p_actor)
          AND EXISTS (SELECT 1 FROM bulk_mail_recipients r WHERE r.batch_id = b.id AND r.tenant_id = p_tenant
            AND (p_site IS NULL OR r.location_id = p_site)
            AND (p_person IS NULL OR r.person_id = p_person)
            AND (p_email IS NULL OR bulk_mail_address_key(r.email) = bulk_mail_address_key(p_email)
                OR (p_reason = 'address_opted_out' AND r.opt_out_alias_key = bulk_mail_address_key(p_email)))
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

COMMIT;
