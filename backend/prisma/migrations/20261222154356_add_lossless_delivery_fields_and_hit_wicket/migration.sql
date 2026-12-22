-- AlterEnum
ALTER TYPE "WicketType" ADD VALUE 'HIT_WICKET';

-- AlterTable
ALTER TABLE "ball_deliveries" ADD COLUMN     "bye_runs" SMALLINT NOT NULL DEFAULT 0,
ADD COLUMN     "completed_runs" SMALLINT NOT NULL DEFAULT 0,
ADD COLUMN     "incoming_batter_id" UUID,
ADD COLUMN     "is_boundary" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "leg_bye_runs" SMALLINT NOT NULL DEFAULT 0,
ADD COLUMN     "no_ball_runs" SMALLINT NOT NULL DEFAULT 0,
ADD COLUMN     "wide_runs" SMALLINT NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "innings" ADD COLUMN     "is_free_hit" BOOLEAN NOT NULL DEFAULT false;

-- AddForeignKey
ALTER TABLE "ball_deliveries" ADD CONSTRAINT "ball_deliveries_incoming_batter_id_fkey" FOREIGN KEY ("incoming_batter_id") REFERENCES "players"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- =====================================================================
-- Lossless scoring integrity CHECK constraints (Phase 4)
-- =====================================================================

-- Individual extra-run columns must be non-negative and sum exactly to extra_runs
ALTER TABLE "ball_deliveries"
  ADD CONSTRAINT "ball_deliveries_extra_split_chk" CHECK (
    "wide_runs" >= 0
    AND "no_ball_runs" >= 0
    AND "bye_runs" >= 0
    AND "leg_bye_runs" >= 0
    AND "extra_runs" = "wide_runs" + "no_ball_runs" + "bye_runs" + "leg_bye_runs"
  ),
  ADD CONSTRAINT "ball_deliveries_extra_mutex_chk" CHECK (
    ("extra_type" = 'NONE' AND "wide_runs" = 0 AND "no_ball_runs" = 0 AND "bye_runs" = 0 AND "leg_bye_runs" = 0)
    OR ("extra_type" = 'WIDE' AND "wide_runs" >= 1 AND "no_ball_runs" = 0 AND "bye_runs" = 0 AND "leg_bye_runs" = 0 AND "batting_runs" = 0)
    OR (
      "extra_type" = 'NO_BALL'
      AND "no_ball_runs" = 1
      AND "wide_runs" = 0
      AND NOT ("bye_runs" > 0 AND "leg_bye_runs" > 0)
      AND NOT ("batting_runs" > 0 AND ("bye_runs" > 0 OR "leg_bye_runs" > 0))
    )
    OR ("extra_type" = 'BYE' AND "bye_runs" >= 1 AND "wide_runs" = 0 AND "no_ball_runs" = 0 AND "leg_bye_runs" = 0 AND "batting_runs" = 0)
    OR ("extra_type" = 'LEG_BYE' AND "leg_bye_runs" >= 1 AND "wide_runs" = 0 AND "no_ball_runs" = 0 AND "bye_runs" = 0 AND "batting_runs" = 0)
  ),
  ADD CONSTRAINT "ball_deliveries_completed_runs_chk" CHECK ("completed_runs" >= 0),
  ADD CONSTRAINT "ball_deliveries_boundary_chk" CHECK (
    "is_boundary" = false
    OR "batting_runs" IN (4, 6)
    OR "wide_runs" = 5
    OR "bye_runs" = 4
    OR "leg_bye_runs" = 4
  ),
  ADD CONSTRAINT "ball_deliveries_incoming_batter_chk" CHECK (
    ("is_wicket" = false AND "incoming_batter_id" IS NULL)
    OR "is_wicket" = true
  );
