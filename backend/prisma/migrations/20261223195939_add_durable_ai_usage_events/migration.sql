-- CreateEnum
CREATE TYPE "AiUsageFeature" AS ENUM ('moderation', 'commentary', 'ask');

-- CreateEnum
CREATE TYPE "AiUsageOutcome" AS ENUM ('RESERVED', 'SUCCEEDED', 'FAILED', 'UNKNOWN');

-- CreateTable
CREATE TABLE "ai_usage_events" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "provider" VARCHAR(20) NOT NULL,
    "feature" "AiUsageFeature" NOT NULL,
    "model" VARCHAR(100) NOT NULL,
    "outcome" "AiUsageOutcome" NOT NULL DEFAULT 'RESERVED',
    "estimated_tokens" INTEGER NOT NULL,
    "actual_tokens" INTEGER,
    "accounted_tokens" INTEGER NOT NULL,
    "status_code" SMALLINT,
    "retry_after_ms" INTEGER,
    "lease_until" TIMESTAMPTZ(6) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ(6),

    CONSTRAINT "ai_usage_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ai_usage_events_provider_created_at_idx" ON "ai_usage_events"("provider", "created_at" DESC);

-- CreateIndex
CREATE INDEX "ai_usage_events_outcome_lease_until_idx" ON "ai_usage_events"("outcome", "lease_until");

-- Domain integrity CHECK constraints (durable accounting safety)
ALTER TABLE "ai_usage_events"
  ADD CONSTRAINT "ai_usage_events_provider_chk" CHECK ("provider" IN ('groq', 'openrouter')),
  ADD CONSTRAINT "ai_usage_events_estimated_tokens_chk" CHECK ("estimated_tokens" >= 0),
  ADD CONSTRAINT "ai_usage_events_actual_tokens_chk" CHECK ("actual_tokens" IS NULL OR "actual_tokens" >= 0),
  ADD CONSTRAINT "ai_usage_events_accounted_tokens_chk" CHECK ("accounted_tokens" >= 0),
  ADD CONSTRAINT "ai_usage_events_status_code_chk" CHECK ("status_code" IS NULL OR ("status_code" >= 100 AND "status_code" <= 599)),
  ADD CONSTRAINT "ai_usage_events_retry_after_ms_chk" CHECK ("retry_after_ms" IS NULL OR "retry_after_ms" >= 0);
