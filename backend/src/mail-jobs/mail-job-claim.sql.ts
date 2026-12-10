// Pre-pinning jobs used the database session's local timestamp for their
// waiting window and claim. Retry schedules have always been absolute UTC.
export const SCAN_JOB_DB_CLOCK_SQL = `CASE WHEN "delivery_mode" IS NULL THEN LOCALTIMESTAMP
  ELSE (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') END`;
export const SCAN_DUE_SQL = `(("status" = 'waiting' AND "send_not_before" <= (${SCAN_JOB_DB_CLOCK_SQL}))
  OR ("status" = 'queued' AND "scheduled_at" <= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'))
  OR ("status" = 'queued' AND "scheduled_at" IS NULL AND "send_not_before" IS NULL))`;
export const SCAN_OVERDUE_SQL = `CASE WHEN "status" = 'waiting' THEN (${SCAN_JOB_DB_CLOCK_SQL}) - "send_not_before"
  WHEN "scheduled_at" IS NOT NULL THEN (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - "scheduled_at"
  ELSE (${SCAN_JOB_DB_CLOCK_SQL}) - "created_at" END`;

export const CLAIM_DUE_MAIL_JOB_SQL = `UPDATE "mail_jobs"
 SET "status" = 'processing', "claimed_at" = (${SCAN_JOB_DB_CLOCK_SQL}),
     "claim_attempt_id" = $1::uuid, "updated_at" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
 WHERE "id" = $2::uuid AND "tenant_id" = $3::uuid
   AND (SELECT set_config('poolduck.scan_mode_pinned', 'v1', true)) = 'v1'
   AND ($4::boolean OR "status" <> 'waiting')
   AND ${SCAN_DUE_SQL}`;
