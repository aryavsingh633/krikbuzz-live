-- DropForeignKey
ALTER TABLE "matches" DROP CONSTRAINT "matches_current_cycle_id_fkey";

-- AlterTable
ALTER TABLE "ai_jobs" ADD COLUMN     "fencing_epoch" BIGINT NOT NULL DEFAULT 0;

-- AddForeignKey
ALTER TABLE "matches" ADD CONSTRAINT "matches_current_cycle_id_id_fkey" FOREIGN KEY ("current_cycle_id", "id") REFERENCES "match_cycles"("id", "match_id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- =====================================================================
-- Hardened CHECK constraints (forward-only audit migration)
-- =====================================================================

-- Reject negative fencing epochs on ai_jobs and require active lease ownership while PROCESSING
ALTER TABLE "ai_jobs"
  ADD CONSTRAINT "ai_jobs_fencing_epoch_chk" CHECK ("fencing_epoch" >= 0),
  ADD CONSTRAINT "ai_jobs_processing_lease_chk" CHECK (
    "status" <> 'PROCESSING'
    OR ("worker_id" IS NOT NULL AND BTRIM("worker_id") <> '' AND "lease_until" IS NOT NULL)
  );

-- Reject empty/whitespace-only simulator lease owners
ALTER TABLE "simulator_leases"
  ADD CONSTRAINT "simulator_leases_owner_chk" CHECK (BTRIM("owner_id") <> '');

-- Enforce exact cricket extra-type legality invariants (wides/no-balls are illegal; fair/bye/leg-bye are legal)
ALTER TABLE "ball_deliveries"
  ADD CONSTRAINT "ball_deliveries_extra_legality_chk" CHECK (
    ("extra_type" IN ('WIDE', 'NO_BALL') AND "is_legal" = false)
    OR ("extra_type" IN ('NONE', 'BYE', 'LEG_BYE') AND "is_legal" = true)
  );

-- Tighten wicket CHECK so every wicket delivery must record dismissed_player_id (striker or non-striker on run-out)
ALTER TABLE "ball_deliveries" DROP CONSTRAINT "ball_deliveries_wicket_chk";
ALTER TABLE "ball_deliveries"
  ADD CONSTRAINT "ball_deliveries_wicket_chk" CHECK (
    ("is_wicket" = false AND "wicket_type" IS NULL AND "dismissed_player_id" IS NULL)
    OR ("is_wicket" = true AND "wicket_type" IS NOT NULL AND "dismissed_player_id" IS NOT NULL)
  );
