-- Phase 13.1 (B1): Persistent Web Push wicket subscriptions, preferences, fenced job queue,
-- and per-subscription delivery tracking. Forward-only; preserves all five existing migrations.

-- CreateEnum
CREATE TYPE "PushSubscriptionStatus" AS ENUM ('ACTIVE', 'DISABLED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "PushJobStatus" AS ENUM ('PENDING', 'PROCESSING', 'DONE', 'FAILED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "PushDeliveryStatus" AS ENUM ('PENDING', 'ACCEPTED', 'EXPIRED_SUB', 'FAILED');

-- CreateTable
CREATE TABLE "push_subscriptions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "user_id" UUID NOT NULL,
    "endpoint" TEXT NOT NULL,
    "p256dh" VARCHAR(255) NOT NULL,
    "auth" VARCHAR(255) NOT NULL,
    "user_agent" VARCHAR(180),
    "status" "PushSubscriptionStatus" NOT NULL DEFAULT 'ACTIVE',
    "last_success_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "push_subscriptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "push_match_preferences" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "subscription_id" UUID NOT NULL,
    "match_id" VARCHAR(64) NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "push_match_preferences_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "push_notification_jobs" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "match_id" VARCHAR(64) NOT NULL,
    "match_cycle_id" UUID NOT NULL,
    "ball_delivery_id" UUID NOT NULL,
    "seq" BIGINT NOT NULL,
    "dedupe_key" VARCHAR(128) NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "PushJobStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" SMALLINT NOT NULL DEFAULT 0,
    "max_attempts" SMALLINT NOT NULL DEFAULT 3,
    "run_after" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "worker_id" VARCHAR(64),
    "fencing_epoch" BIGINT NOT NULL DEFAULT 0,
    "lease_until" TIMESTAMPTZ(6),
    "last_error" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ(6),

    CONSTRAINT "push_notification_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "push_notification_deliveries" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "job_id" UUID NOT NULL,
    "subscription_id" UUID NOT NULL,
    "status" "PushDeliveryStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" SMALLINT NOT NULL DEFAULT 0,
    "status_code" SMALLINT,
    "next_retry_at" TIMESTAMPTZ(6),
    "last_error" VARCHAR(200),
    "attempted_at" TIMESTAMPTZ(6),
    "accepted_at" TIMESTAMPTZ(6),

    CONSTRAINT "push_notification_deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "push_subscriptions_endpoint_key" ON "push_subscriptions"("endpoint");
CREATE INDEX "push_subscriptions_user_id_status_idx" ON "push_subscriptions"("user_id", "status");
CREATE INDEX "push_match_preferences_match_id_enabled_idx" ON "push_match_preferences"("match_id", "enabled");
CREATE UNIQUE INDEX "push_match_preferences_subscription_id_match_id_key" ON "push_match_preferences"("subscription_id", "match_id");
CREATE UNIQUE INDEX "push_notification_jobs_ball_delivery_id_key" ON "push_notification_jobs"("ball_delivery_id");
CREATE UNIQUE INDEX "push_notification_jobs_dedupe_key_key" ON "push_notification_jobs"("dedupe_key");
CREATE INDEX "push_notification_jobs_status_run_after_idx" ON "push_notification_jobs"("status", "run_after");
CREATE UNIQUE INDEX "push_notification_jobs_ball_delivery_id_match_id_seq_key" ON "push_notification_jobs"("ball_delivery_id", "match_id", "seq");
CREATE INDEX "push_notification_deliveries_job_id_status_idx" ON "push_notification_deliveries"("job_id", "status");
CREATE INDEX "push_notification_deliveries_subscription_id_status_idx" ON "push_notification_deliveries"("subscription_id", "status");
CREATE UNIQUE INDEX "push_notification_deliveries_job_id_subscription_id_key" ON "push_notification_deliveries"("job_id", "subscription_id");

-- AddForeignKey
ALTER TABLE "push_subscriptions" ADD CONSTRAINT "push_subscriptions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "push_match_preferences" ADD CONSTRAINT "push_match_preferences_subscription_id_fkey" FOREIGN KEY ("subscription_id") REFERENCES "push_subscriptions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "push_match_preferences" ADD CONSTRAINT "push_match_preferences_match_id_fkey" FOREIGN KEY ("match_id") REFERENCES "matches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "push_notification_jobs" ADD CONSTRAINT "push_notification_jobs_match_id_fkey" FOREIGN KEY ("match_id") REFERENCES "matches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "push_notification_jobs" ADD CONSTRAINT "push_notification_jobs_match_cycle_id_match_id_fkey" FOREIGN KEY ("match_cycle_id", "match_id") REFERENCES "match_cycles"("id", "match_id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "push_notification_jobs" ADD CONSTRAINT "push_notification_jobs_ball_delivery_id_match_id_seq_fkey" FOREIGN KEY ("ball_delivery_id", "match_id", "seq") REFERENCES "ball_deliveries"("id", "match_id", "seq") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "push_notification_deliveries" ADD CONSTRAINT "push_notification_deliveries_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "push_notification_jobs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "push_notification_deliveries" ADD CONSTRAINT "push_notification_deliveries_subscription_id_fkey" FOREIGN KEY ("subscription_id") REFERENCES "push_subscriptions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- B1 Security & Integrity CHECK Constraints
ALTER TABLE "push_subscriptions"
  ADD CONSTRAINT "push_subscriptions_https_endpoint_chk" CHECK ("endpoint" LIKE 'https://%' AND char_length("endpoint") <= 2048),
  ADD CONSTRAINT "push_subscriptions_keys_nonempty_chk" CHECK (char_length(btrim("p256dh")) > 0 AND char_length(btrim("auth")) > 0);

ALTER TABLE "push_notification_jobs"
  ADD CONSTRAINT "push_notification_jobs_seq_chk" CHECK ("seq" >= 1),
  ADD CONSTRAINT "push_notification_jobs_attempts_chk" CHECK ("attempts" >= 0 AND "max_attempts" >= 1),
  ADD CONSTRAINT "push_notification_jobs_fencing_epoch_chk" CHECK ("fencing_epoch" >= 0),
  ADD CONSTRAINT "push_notification_jobs_payload_obj_chk" CHECK (jsonb_typeof("payload") = 'object'),
  ADD CONSTRAINT "push_notification_jobs_processing_lease_chk" CHECK (
    "status" <> 'PROCESSING' OR ("worker_id" IS NOT NULL AND "lease_until" IS NOT NULL)
  );

ALTER TABLE "push_notification_deliveries"
  ADD CONSTRAINT "push_notification_deliveries_attempts_chk" CHECK ("attempts" >= 0);

CREATE INDEX "push_notification_jobs_active_queue_idx"
  ON "push_notification_jobs" ("status", "run_after")
  WHERE "status" IN ('PENDING', 'PROCESSING');
