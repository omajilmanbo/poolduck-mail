BEGIN;

CREATE INDEX bulk_mail_batches_due_at_id_idx
    ON bulk_mail_batches ((created_at + interval '1 year'), id);

-- The worker locks the batch before claim, stale-claim recovery and dispatch.
-- Destruction locks the same batch, then reads this predicate afresh.
CREATE FUNCTION bulk_mail_family_safe(p_tenant uuid, p_batch uuid, retiring boolean)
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
                (retiring AND g.status = 'queued' AND g.claimed_at IS NULL)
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

-- Keep the creator RESTRICT FK for old Staging callers. In Production the
-- old application rewrites users in place, so also guard the final tombstone.
CREATE FUNCTION require_bulk_mail_cleanup() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF EXISTS (SELECT FROM bulk_mail_batches WHERE tenant_id = NEW.id)
        OR EXISTS (SELECT FROM bulk_mail_opt_outs WHERE tenant_id = NEW.id)
        OR EXISTS (SELECT FROM bulk_mail_consents WHERE tenant_id = NEW.id)
        OR EXISTS (SELECT FROM bulk_mail_eligibility_fences WHERE tenant_id = NEW.id) THEN
        RAISE EXCEPTION 'BULK_MAIL_REMAINS' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER require_bulk_mail_cleanup BEFORE UPDATE OF status ON tenants
    FOR EACH ROW WHEN (NEW.status = 'purged' AND OLD.status <> 'purged')
    EXECUTE FUNCTION require_bulk_mail_cleanup();

-- Serialize new roots and current preferences with the tenant lifecycle lock.
-- Existing attempts can still record verified call closure during compensation.
CREATE TRIGGER bulk_mail_batch_tenant_guard BEFORE INSERT ON bulk_mail_batches
    FOR EACH ROW EXECUTE FUNCTION reject_purged_tenant_current_write();
CREATE TRIGGER bulk_mail_consent_tenant_guard BEFORE INSERT OR UPDATE ON bulk_mail_consents
    FOR EACH ROW EXECUTE FUNCTION reject_purged_tenant_current_write();
CREATE TRIGGER bulk_mail_opt_out_tenant_guard BEFORE INSERT OR UPDATE ON bulk_mail_opt_outs
    FOR EACH ROW EXECUTE FUNCTION reject_purged_tenant_current_write();

COMMIT;
