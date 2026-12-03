BEGIN;

-- ADR-023 permits a deleted_at value only in a non-active lifecycle state.
-- Watching status captures every loss of tenant eligibility and also lets
-- an empty database roll back the optional lifecycle columns.
DROP TRIGGER capture_bulk_inactive_tenant ON tenants;
CREATE TRIGGER capture_bulk_inactive_tenant AFTER UPDATE OF status ON tenants
    FOR EACH ROW WHEN (OLD.status = 'active' AND NEW.status <> 'active')
    EXECUTE FUNCTION capture_bulk_mail_eligibility_loss();

COMMIT;
