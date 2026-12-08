BEGIN;
LOCK TABLE "tenants", "scan_adjustments" IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "scan_adjustments") THEN
    RAISE EXCEPTION 'SCAN_ADJUSTMENT_ROLLBACK_HAS_RECORDS';
  END IF;
END $$;
DROP TRIGGER require_scan_adjustment_cleanup ON "tenants";
DROP FUNCTION require_scan_adjustment_cleanup();
DROP TABLE "scan_adjustments";
DROP INDEX "scan_events_adjustment_scope_key";
DROP INDEX "person_mappings_adjustment_scope_key";
COMMIT;
