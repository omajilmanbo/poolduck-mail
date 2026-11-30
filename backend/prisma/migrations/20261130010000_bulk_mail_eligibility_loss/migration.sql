BEGIN;

ALTER TABLE bulk_mail_batches ADD COLUMN eligibility_loss_reason VARCHAR(32);
ALTER TABLE bulk_mail_batches ALTER COLUMN created_at SET DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'UTC');
CREATE TABLE bulk_mail_eligibility_fences (
    tenant_id UUID PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE ON UPDATE CASCADE,
    version BIGINT NOT NULL
);
CREATE INDEX bulk_mail_pending_groups_by_tenant ON bulk_mail_groups (tenant_id, batch_id)
    WHERE status IN ('queued','processing');
INSERT INTO bulk_mail_eligibility_fences (tenant_id, version)
    SELECT tenant_id, 0 FROM (SELECT tenant_id FROM bulk_mail_consents UNION SELECT tenant_id FROM bulk_mail_batches) t;

-- Explicit service-notice consent precedes any valid preview/confirmation. A
-- tenant which has never used bulk mail acquires no new rows on ordinary writes.
CREATE FUNCTION register_bulk_mail_tenant() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO bulk_mail_eligibility_fences VALUES (NEW.tenant_id, 0) ON CONFLICT DO NOTHING;
    RETURN NULL;
END;
$$;
CREATE TRIGGER register_bulk_mail_tenant AFTER INSERT OR UPDATE OF tenant_id ON bulk_mail_consents
    FOR EACH ROW EXECUTE FUNCTION register_bulk_mail_tenant();

-- A batch and a concurrent withdrawal must agree which commits first, even
-- if the confirmation used an older SERIALIZABLE snapshot. Both writers touch
-- this tenant-specific row. A serialization conflict retries the entire request.
CREATE FUNCTION fence_bulk_mail_confirmation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    UPDATE bulk_mail_eligibility_fences SET version = version + 1 WHERE tenant_id = NEW.tenant_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'BULK_MAIL_CONSENT_REQUIRED' USING ERRCODE = 'check_violation'; END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER fence_bulk_mail_confirmation BEFORE INSERT ON bulk_mail_batches
    FOR EACH ROW EXECUTE FUNCTION fence_bulk_mail_confirmation();

-- Preserve the first safety reason on every affected open batch. The worker
-- holds the same batch lock across its pre-call check and synchronous mock call.
-- A dispatch which already won that lock settles its genuine result.
CREATE FUNCTION latch_bulk_mail_eligibility_loss(
    p_tenant UUID, p_reason TEXT, p_actor UUID DEFAULT NULL, p_site UUID DEFAULT NULL,
    p_person UUID DEFAULT NULL, p_email TEXT DEFAULT NULL, p_missing_assignment BOOLEAN DEFAULT FALSE
) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    UPDATE bulk_mail_eligibility_fences SET version = version + 1 WHERE tenant_id = p_tenant;
    IF NOT FOUND THEN RETURN; END IF;
    WITH pending AS MATERIALIZED (
        SELECT DISTINCT batch_id FROM bulk_mail_groups WHERE tenant_id = p_tenant AND status IN ('queued','processing')
    ), affected AS MATERIALIZED (
        SELECT b.id FROM pending JOIN bulk_mail_batches b ON b.id = pending.batch_id
        WHERE b.tenant_id = p_tenant AND b.stopped_at IS NULL AND b.eligibility_loss_reason IS NULL
          AND (p_actor IS NULL OR b.actor_id = p_actor)
          AND EXISTS (SELECT 1 FROM bulk_mail_recipients r WHERE r.batch_id = b.id AND r.tenant_id = p_tenant
            AND (p_site IS NULL OR r.location_id = p_site)
            AND (p_person IS NULL OR r.person_id = p_person)
            AND (p_email IS NULL OR r.email = p_email)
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

CREATE FUNCTION capture_bulk_mail_eligibility_loss() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    utc_now TIMESTAMP := clock_timestamp() AT TIME ZONE 'UTC';
BEGIN
    CASE TG_TABLE_NAME
    WHEN 'tenants' THEN
        PERFORM latch_bulk_mail_eligibility_loss(OLD.id, 'tenant_inactive');
    WHEN 'subscriptions' THEN
        -- An expiry can take place while no worker runs. A subsequent renewal
        -- observes the previous interval's end and cannot release those old batches.
        IF TG_OP = 'DELETE' OR OLD.tenant_id <> NEW.tenant_id OR
           OLD.status NOT IN ('active','trial') OR OLD.start_at > utc_now OR OLD.end_at <= utc_now OR
           NEW.status NOT IN ('active','trial') OR NEW.start_at > utc_now OR NEW.end_at <= utc_now THEN
            PERFORM latch_bulk_mail_eligibility_loss(OLD.tenant_id, 'subscription_blocked');
        END IF;
    WHEN 'users' THEN
        IF NEW.status <> 'active' OR NEW.must_change_password OR NEW.role NOT IN ('operator','tenant_manager') THEN
            PERFORM latch_bulk_mail_eligibility_loss(OLD.tenant_id, 'actor_blocked', p_actor => OLD.id);
        ELSIF OLD.role = 'tenant_manager' AND NEW.role = 'operator' THEN
            PERFORM latch_bulk_mail_eligibility_loss(OLD.tenant_id, 'actor_blocked',
                p_actor => OLD.id, p_missing_assignment => TRUE);
        END IF;
    WHEN 'operator_location_assignments' THEN
        IF EXISTS (SELECT 1 FROM users WHERE id = OLD.operator_id AND tenant_id = OLD.tenant_id AND role = 'operator') THEN
            PERFORM latch_bulk_mail_eligibility_loss(OLD.tenant_id, 'location_revoked',
                p_actor => OLD.operator_id, p_site => OLD.location_id);
        END IF;
    WHEN 'locations' THEN
        PERFORM latch_bulk_mail_eligibility_loss(OLD.tenant_id, 'location_blocked', p_site => OLD.id);
    WHEN 'person_mappings' THEN
        PERFORM latch_bulk_mail_eligibility_loss(OLD.tenant_id, 'person_changed', p_person => OLD.id);
    WHEN 'bulk_mail_consents' THEN
        PERFORM latch_bulk_mail_eligibility_loss(OLD.tenant_id, 'consent_revoked',
            p_site => OLD.location_id, p_person => OLD.person_id, p_email => OLD.email);
    WHEN 'bulk_mail_opt_outs' THEN
        PERFORM latch_bulk_mail_eligibility_loss(NEW.tenant_id, 'address_opted_out', p_email => lower(btrim(NEW.email)));
    END CASE;
    RETURN NULL;
END;
$$;

CREATE TRIGGER capture_bulk_inactive_tenant AFTER UPDATE OF status, deleted_at ON tenants
    FOR EACH ROW WHEN (OLD.status = 'active' AND OLD.deleted_at IS NULL
        AND (NEW.status <> 'active' OR NEW.deleted_at IS NOT NULL))
    EXECUTE FUNCTION capture_bulk_mail_eligibility_loss();
CREATE TRIGGER capture_bulk_subscription_gap AFTER UPDATE OF status, start_at, end_at, tenant_id OR DELETE ON subscriptions
    FOR EACH ROW EXECUTE FUNCTION capture_bulk_mail_eligibility_loss();
-- A renewal transaction may begin before the deadline and remain uncommitted
-- until after it. Other sessions have then observed a gap in the old coverage.
CREATE CONSTRAINT TRIGGER capture_bulk_subscription_late_commit AFTER UPDATE ON subscriptions
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD.end_at IS DISTINCT FROM NEW.end_at)
    EXECUTE FUNCTION capture_bulk_mail_eligibility_loss();
CREATE TRIGGER capture_bulk_actor_loss AFTER UPDATE OF status, role, must_change_password ON users
    FOR EACH ROW WHEN ((OLD.status, OLD.role, OLD.must_change_password) IS DISTINCT FROM
        (NEW.status, NEW.role, NEW.must_change_password))
    EXECUTE FUNCTION capture_bulk_mail_eligibility_loss();
CREATE TRIGGER capture_bulk_assignment_delete AFTER DELETE ON operator_location_assignments
    FOR EACH ROW EXECUTE FUNCTION capture_bulk_mail_eligibility_loss();
CREATE TRIGGER capture_bulk_assignment_change AFTER UPDATE OF tenant_id, operator_id, location_id ON operator_location_assignments
    FOR EACH ROW WHEN ((OLD.tenant_id, OLD.operator_id, OLD.location_id) IS DISTINCT FROM
        (NEW.tenant_id, NEW.operator_id, NEW.location_id))
    EXECUTE FUNCTION capture_bulk_mail_eligibility_loss();
CREATE TRIGGER capture_bulk_location_change AFTER UPDATE OF status, deleted_at, tenant_id ON locations
    FOR EACH ROW WHEN (OLD.tenant_id <> NEW.tenant_id OR (OLD.status = 'active' AND OLD.deleted_at IS NULL AND
        (NEW.status <> 'active' OR NEW.deleted_at IS NOT NULL)))
    EXECUTE FUNCTION capture_bulk_mail_eligibility_loss();
CREATE TRIGGER capture_bulk_location_delete AFTER DELETE ON locations
    FOR EACH ROW EXECUTE FUNCTION capture_bulk_mail_eligibility_loss();
CREATE TRIGGER capture_bulk_person_change AFTER UPDATE OF status, deleted_at, email, location_id, tenant_id ON person_mappings
    FOR EACH ROW WHEN ((OLD.location_id, OLD.tenant_id, OLD.email) IS DISTINCT FROM (NEW.location_id, NEW.tenant_id, NEW.email)
        OR (OLD.status = 'active' AND OLD.deleted_at IS NULL AND (NEW.status <> 'active' OR NEW.deleted_at IS NOT NULL)))
    EXECUTE FUNCTION capture_bulk_mail_eligibility_loss();
CREATE TRIGGER capture_bulk_person_delete AFTER DELETE ON person_mappings
    FOR EACH ROW EXECUTE FUNCTION capture_bulk_mail_eligibility_loss();
CREATE TRIGGER capture_bulk_consent_delete AFTER DELETE ON bulk_mail_consents
    FOR EACH ROW EXECUTE FUNCTION capture_bulk_mail_eligibility_loss();
CREATE TRIGGER capture_bulk_consent_change AFTER UPDATE OF tenant_id, person_id, location_id, email ON bulk_mail_consents
    FOR EACH ROW WHEN ((OLD.tenant_id, OLD.person_id, OLD.location_id, OLD.email) IS DISTINCT FROM
        (NEW.tenant_id, NEW.person_id, NEW.location_id, NEW.email))
    EXECUTE FUNCTION capture_bulk_mail_eligibility_loss();
CREATE TRIGGER capture_bulk_opt_out AFTER INSERT OR UPDATE OF tenant_id, email ON bulk_mail_opt_outs
    FOR EACH ROW EXECUTE FUNCTION capture_bulk_mail_eligibility_loss();

-- Older pending batches have no continuous eligibility evidence. Their already
-- completed group receipts stay intact; their remaining groups require a new confirmation.
UPDATE bulk_mail_batches b SET eligibility_loss_reason = 'eligibility_unverified'
WHERE b.stopped_at IS NULL AND EXISTS (
    SELECT 1 FROM bulk_mail_groups g WHERE g.batch_id = b.id AND g.status IN ('queued','processing')
);
COMMIT;
