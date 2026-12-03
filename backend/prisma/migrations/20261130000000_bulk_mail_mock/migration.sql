-- CreateTable
CREATE TABLE "bulk_mail_consents" (
    "tenant_id" UUID NOT NULL,
    "person_id" UUID NOT NULL,
    "location_id" UUID NOT NULL,
    "email" VARCHAR(255) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bulk_mail_consents_pkey" PRIMARY KEY ("tenant_id","person_id")
);

-- CreateTable
CREATE TABLE "bulk_mail_opt_outs" (
    "tenant_id" UUID NOT NULL,
    "email" VARCHAR(255) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bulk_mail_opt_outs_pkey" PRIMARY KEY ("tenant_id","email")
);

-- CreateTable
CREATE TABLE "bulk_mail_batches" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "actor_id" UUID NOT NULL,
    "subject" VARCHAR(255) NOT NULL,
    "body" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "stopped_at" TIMESTAMP(3),

    CONSTRAINT "bulk_mail_batches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bulk_mail_groups" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "position" INTEGER NOT NULL,
    "status" VARCHAR(32) NOT NULL DEFAULT 'queued',
    "retry_count" INTEGER NOT NULL DEFAULT 0,
    "scheduled_at" TIMESTAMP(3),
    "claimed_at" TIMESTAMP(3),

    CONSTRAINT "bulk_mail_groups_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bulk_mail_recipients" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "group_id" UUID NOT NULL,
    "location_id" UUID NOT NULL,
    "location_name" VARCHAR(255) NOT NULL,
    "person_id" UUID NOT NULL,
    "person_name" VARCHAR(255) NOT NULL,
    "email" VARCHAR(255) NOT NULL,

    CONSTRAINT "bulk_mail_recipients_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bulk_mail_attempts" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "group_id" UUID NOT NULL,
    "status" VARCHAR(32) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMP(3),
    "provider_call_closed_at" TIMESTAMP(3),
    "target_count" INTEGER NOT NULL,
    "accepted_count" INTEGER NOT NULL DEFAULT 0,
    "suppressed_count" INTEGER NOT NULL DEFAULT 0,
    "results" JSONB,

    CONSTRAINT "bulk_mail_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "bulk_mail_batches_tenant_id_created_at_id_idx" ON "bulk_mail_batches"("tenant_id", "created_at", "id");

-- CreateIndex
CREATE UNIQUE INDEX "bulk_mail_batches_tenant_id_id_key" ON "bulk_mail_batches"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "bulk_mail_groups_status_scheduled_at_idx" ON "bulk_mail_groups"("status", "scheduled_at");

-- CreateIndex
CREATE UNIQUE INDEX "bulk_mail_groups_tenant_id_id_key" ON "bulk_mail_groups"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "bulk_mail_groups_tenant_id_batch_id_id_key" ON "bulk_mail_groups"("tenant_id", "batch_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "bulk_mail_groups_batch_id_position_key" ON "bulk_mail_groups"("batch_id", "position");

-- CreateIndex
CREATE INDEX "bulk_mail_recipients_tenant_id_group_id_idx" ON "bulk_mail_recipients"("tenant_id", "group_id");

-- CreateIndex
CREATE UNIQUE INDEX "bulk_mail_recipients_batch_id_person_id_key" ON "bulk_mail_recipients"("batch_id", "person_id");

-- CreateIndex
CREATE INDEX "bulk_mail_attempts_tenant_id_group_id_idx" ON "bulk_mail_attempts"("tenant_id", "group_id");

-- CreateIndex
CREATE UNIQUE INDEX "person_mappings_tenant_id_id_key" ON "person_mappings"("tenant_id", "id");

-- AddForeignKey
ALTER TABLE "bulk_mail_consents" ADD CONSTRAINT "bulk_mail_consents_tenant_id_person_id_fkey" FOREIGN KEY ("tenant_id", "person_id") REFERENCES "person_mappings"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bulk_mail_opt_outs" ADD CONSTRAINT "bulk_mail_opt_outs_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bulk_mail_batches" ADD CONSTRAINT "bulk_mail_batches_tenant_id_actor_id_fkey" FOREIGN KEY ("tenant_id", "actor_id") REFERENCES "users"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bulk_mail_groups" ADD CONSTRAINT "bulk_mail_groups_tenant_id_batch_id_fkey" FOREIGN KEY ("tenant_id", "batch_id") REFERENCES "bulk_mail_batches"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bulk_mail_recipients" ADD CONSTRAINT "bulk_mail_recipients_tenant_id_batch_id_fkey" FOREIGN KEY ("tenant_id", "batch_id") REFERENCES "bulk_mail_batches"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bulk_mail_recipients" ADD CONSTRAINT "bulk_mail_recipients_tenant_id_batch_id_group_id_fkey" FOREIGN KEY ("tenant_id", "batch_id", "group_id") REFERENCES "bulk_mail_groups"("tenant_id", "batch_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bulk_mail_attempts" ADD CONSTRAINT "bulk_mail_attempts_tenant_id_group_id_fkey" FOREIGN KEY ("tenant_id", "group_id") REFERENCES "bulk_mail_groups"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A grant belongs to the original mapping, location and address. Moving
-- away and later moving back must not silently restore the previous grant.
CREATE FUNCTION revoke_changed_bulk_mail_consent() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM bulk_mail_consents WHERE tenant_id = OLD.tenant_id AND person_id = OLD.id;
    RETURN NEW;
END;
$$;

CREATE TRIGGER invalidate_bulk_mail_consent
BEFORE UPDATE OF location_id, email, status ON person_mappings
FOR EACH ROW WHEN (OLD.location_id IS DISTINCT FROM NEW.location_id
    OR OLD.email IS DISTINCT FROM NEW.email OR NEW.status = 'purged')
EXECUTE FUNCTION revoke_changed_bulk_mail_consent();
