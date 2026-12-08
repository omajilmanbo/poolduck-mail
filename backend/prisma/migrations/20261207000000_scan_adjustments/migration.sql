BEGIN;

CREATE UNIQUE INDEX "person_mappings_adjustment_scope_key"
    ON "person_mappings" ("tenant_id", "location_id", "id");
CREATE UNIQUE INDEX "scan_events_adjustment_scope_key"
    ON "scan_events" ("tenant_id", "location_id", "person_mapping_id", "id");

CREATE TABLE "scan_adjustments" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "location_id" UUID NOT NULL,
    "person_mapping_id" UUID NOT NULL,
    "actor_user_id" UUID NOT NULL,
    "scan_event_id" UUID,
    "kind" VARCHAR(24) NOT NULL,
    "action" VARCHAR(16) NOT NULL,
    "original_action" VARCHAR(16),
    "version" INTEGER,
    "reason" VARCHAR(500) NOT NULL,
    "occurred_at" TIMESTAMP(3) NOT NULL,
    "recorded_at" TIMESTAMP(3) NOT NULL,
    "idempotency_key_hash" VARCHAR(64) NOT NULL,
    "request_fingerprint" VARCHAR(64) NOT NULL,
    CONSTRAINT "scan_adjustments_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "scan_adjustments_action_check" CHECK ("action" IN ('entry', 'exit')),
    CONSTRAINT "scan_adjustments_reason_check" CHECK ("reason" ~ '[^[:space:]]'),
    CONSTRAINT "scan_adjustments_shape_check" CHECK (
      ("kind" = 'replace_action' AND "scan_event_id" IS NOT NULL AND "version" IS NOT NULL AND "version" > 0
        AND "original_action" IS NOT NULL AND "original_action" IN ('entry', 'exit', 'unknown'))
      OR
      ("kind" = 'insert_missing_action' AND "scan_event_id" IS NULL AND "version" IS NULL
        AND "original_action" IS NULL AND "occurred_at" <= "recorded_at"
        AND "occurred_at" >= "recorded_at" - INTERVAL '168 hours')
    ),
    CONSTRAINT "scan_adjustments_tenant_id_fkey" FOREIGN KEY ("tenant_id")
      REFERENCES "tenants" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "scan_adjustments_tenant_id_location_id_fkey" FOREIGN KEY ("tenant_id", "location_id")
      REFERENCES "locations" ("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "scan_adjustments_tenant_id_location_id_person_mapping_id_fkey"
      FOREIGN KEY ("tenant_id", "location_id", "person_mapping_id")
      REFERENCES "person_mappings" ("tenant_id", "location_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "scan_adjustments_tenant_id_actor_user_id_fkey" FOREIGN KEY ("tenant_id", "actor_user_id")
      REFERENCES "users" ("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "scan_adjustments_device_scope_fkey"
      FOREIGN KEY ("tenant_id", "location_id", "person_mapping_id", "scan_event_id")
      REFERENCES "scan_events" ("tenant_id", "location_id", "person_mapping_id", "id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "scan_adjustments_scan_event_id_version_key" ON "scan_adjustments" ("scan_event_id", "version");
CREATE UNIQUE INDEX "scan_adjustments_replay_key" ON "scan_adjustments" ("tenant_id", "actor_user_id", "idempotency_key_hash");
CREATE INDEX "scan_adjustments_history_idx" ON "scan_adjustments" ("tenant_id", "location_id", "kind", "occurred_at", "id");
CREATE INDEX "scan_adjustments_person_idx" ON "scan_adjustments" ("tenant_id", "location_id", "person_mapping_id", "occurred_at", "id");
CREATE INDEX "scan_adjustments_due_at_id_idx" ON "scan_adjustments" (("recorded_at" + interval '1 year'), "id")
    WHERE "kind" = 'insert_missing_action';

-- Older applications can rewrite tenant tombstones without deleting independent adjustments.
CREATE FUNCTION require_scan_adjustment_cleanup() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM scan_adjustments WHERE tenant_id = NEW.id) THEN
        RAISE EXCEPTION 'SCAN_ADJUSTMENTS_REMAIN' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER require_scan_adjustment_cleanup BEFORE UPDATE OF status ON tenants
    FOR EACH ROW WHEN (NEW.status = 'purged' AND OLD.status <> 'purged')
    EXECUTE FUNCTION require_scan_adjustment_cleanup();

CREATE TRIGGER scan_adjustment_tenant_guard BEFORE INSERT ON scan_adjustments
    FOR EACH ROW EXECUTE FUNCTION reject_purged_tenant_current_write();

COMMIT;
