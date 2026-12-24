-- Phase 12.2 (G2): Persistent AI-generated innings summaries & usage feature enum extension.
-- Forward-only migration; preserves all four existing migrations and historical data.

-- AlterEnum
ALTER TYPE "AiUsageFeature" ADD VALUE 'innings_summary';

-- CreateTable
CREATE TABLE "innings_summaries" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "match_id" VARCHAR(64) NOT NULL,
    "match_cycle_id" UUID NOT NULL,
    "innings_id" UUID NOT NULL,
    "innings_number" SMALLINT NOT NULL,
    "terminal_seq" BIGINT NOT NULL,
    "highlights" JSONB NOT NULL,
    "snapshot" JSONB NOT NULL,
    "provider" VARCHAR(20) NOT NULL,
    "model" VARCHAR(100) NOT NULL,
    "generated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "innings_summaries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "innings_summaries_innings_id_key" ON "innings_summaries"("innings_id");

-- CreateIndex
CREATE INDEX "innings_summaries_match_id_match_cycle_id_innings_number_idx" ON "innings_summaries"("match_id", "match_cycle_id", "innings_number");

-- CreateIndex
CREATE UNIQUE INDEX "innings_summaries_match_cycle_id_innings_number_key" ON "innings_summaries"("match_cycle_id", "innings_number");

-- CreateIndex
CREATE UNIQUE INDEX "innings_summaries_innings_id_match_cycle_id_innings_number_key" ON "innings_summaries"("innings_id", "match_cycle_id", "innings_number");

-- AddForeignKey
ALTER TABLE "innings_summaries" ADD CONSTRAINT "innings_summaries_match_id_fkey" FOREIGN KEY ("match_id") REFERENCES "matches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "innings_summaries" ADD CONSTRAINT "innings_summaries_match_cycle_id_match_id_fkey" FOREIGN KEY ("match_cycle_id", "match_id") REFERENCES "match_cycles"("id", "match_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "innings_summaries" ADD CONSTRAINT "innings_summaries_innings_id_match_cycle_id_innings_number_fkey" FOREIGN KEY ("innings_id", "match_cycle_id", "innings_number") REFERENCES "innings"("id", "match_cycle_id", "innings_number") ON DELETE RESTRICT ON UPDATE CASCADE;

-- G2 Data Integrity CHECK Constraints:
-- Enforce valid innings numbers, positive terminal ball sequence, non-blank provider/model,
-- and EXACTLY three validated highlight objects before a summary row can be persisted.
ALTER TABLE "innings_summaries"
  ADD CONSTRAINT "innings_summaries_innings_number_chk" CHECK ("innings_number" IN (1, 2)),
  ADD CONSTRAINT "innings_summaries_terminal_seq_chk" CHECK ("terminal_seq" >= 1),
  ADD CONSTRAINT "innings_summaries_highlights_three_chk" CHECK (
    jsonb_typeof("highlights") = 'array' AND jsonb_array_length("highlights") = 3
  ),
  ADD CONSTRAINT "innings_summaries_snapshot_obj_chk" CHECK (jsonb_typeof("snapshot") = 'object'),
  ADD CONSTRAINT "innings_summaries_provider_nonempty_chk" CHECK (char_length(btrim("provider")) > 0),
  ADD CONSTRAINT "innings_summaries_model_nonempty_chk" CHECK (char_length(btrim("model")) > 0);
