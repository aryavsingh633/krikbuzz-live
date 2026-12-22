-- CreateEnum
CREATE TYPE "Role" AS ENUM ('FAN', 'ADMIN');

-- CreateEnum
CREATE TYPE "PlayerRole" AS ENUM ('BATTER', 'BOWLER', 'ALL_ROUNDER', 'WK');

-- CreateEnum
CREATE TYPE "CycleStatus" AS ENUM ('LIVE', 'COMPLETED');

-- CreateEnum
CREATE TYPE "InningsStatus" AS ENUM ('LIVE', 'COMPLETED');

-- CreateEnum
CREATE TYPE "ExtraType" AS ENUM ('NONE', 'WIDE', 'NO_BALL', 'BYE', 'LEG_BYE');

-- CreateEnum
CREATE TYPE "WicketType" AS ENUM ('BOWLED', 'CAUGHT', 'LBW', 'RUN_OUT', 'STUMPED');

-- CreateEnum
CREATE TYPE "OverResultStatus" AS ENUM ('COMPLETED', 'VOIDED');

-- CreateEnum
CREATE TYPE "PredictionBucket" AS ENUM ('0-5', '6-10', '11+');

-- CreateEnum
CREATE TYPE "PredictionStatus" AS ENUM ('PENDING', 'SETTLED', 'VOIDED');

-- CreateEnum
CREATE TYPE "ModerationStatus" AS ENUM ('APPROVED');

-- CreateEnum
CREATE TYPE "AiJobType" AS ENUM ('COMMENTARY', 'INNINGS_SUMMARY');

-- CreateEnum
CREATE TYPE "AiJobStatus" AS ENUM ('PENDING', 'PROCESSING', 'DONE', 'FAILED');

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "email" VARCHAR(255) NOT NULL,
    "password_hash" TEXT NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "role" "Role" NOT NULL DEFAULT 'FAN',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "teams" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "code" VARCHAR(10) NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "short_name" VARCHAR(30) NOT NULL,

    CONSTRAINT "teams_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "players" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "team_id" UUID NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "role" "PlayerRole" NOT NULL,
    "batting_order" SMALLINT NOT NULL,
    "can_bowl" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "players_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "matches" (
    "id" VARCHAR(64) NOT NULL,
    "title" VARCHAR(120) NOT NULL,
    "is_simulated" BOOLEAN NOT NULL DEFAULT true,
    "team_a_id" UUID NOT NULL,
    "team_b_id" UUID NOT NULL,
    "max_overs" SMALLINT NOT NULL DEFAULT 20,
    "last_seq" BIGINT NOT NULL DEFAULT 0,
    "current_cycle_id" UUID,
    "sim_enabled" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "matches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "simulator_leases" (
    "match_id" VARCHAR(64) NOT NULL,
    "owner_id" VARCHAR(64) NOT NULL,
    "fencing_epoch" BIGINT NOT NULL DEFAULT 0,
    "lease_until" TIMESTAMPTZ(6) NOT NULL,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "simulator_leases_pkey" PRIMARY KEY ("match_id")
);

-- CreateTable
CREATE TABLE "match_cycles" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "match_id" VARCHAR(64) NOT NULL,
    "cycle_number" INTEGER NOT NULL,
    "status" "CycleStatus" NOT NULL,
    "current_innings_number" SMALLINT NOT NULL DEFAULT 1,
    "toss_winner_team_id" UUID NOT NULL,
    "batting_first_team_id" UUID NOT NULL,
    "winner_team_id" UUID,
    "result_summary" VARCHAR(200),
    "started_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ(6),

    CONSTRAINT "match_cycles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "innings" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "match_cycle_id" UUID NOT NULL,
    "innings_number" SMALLINT NOT NULL,
    "batting_team_id" UUID NOT NULL,
    "bowling_team_id" UUID NOT NULL,
    "status" "InningsStatus" NOT NULL,
    "total_runs" INTEGER NOT NULL DEFAULT 0,
    "wickets" SMALLINT NOT NULL DEFAULT 0,
    "legal_balls" INTEGER NOT NULL DEFAULT 0,
    "extras_total" INTEGER NOT NULL DEFAULT 0,
    "wides" INTEGER NOT NULL DEFAULT 0,
    "no_balls" INTEGER NOT NULL DEFAULT 0,
    "byes" INTEGER NOT NULL DEFAULT 0,
    "leg_byes" INTEGER NOT NULL DEFAULT 0,
    "target_runs" INTEGER,
    "striker_id" UUID,
    "non_striker_id" UUID,
    "current_bowler_id" UUID,
    "previous_bowler_id" UUID,
    "completed_at" TIMESTAMPTZ(6),

    CONSTRAINT "innings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ball_deliveries" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "match_id" VARCHAR(64) NOT NULL,
    "match_cycle_id" UUID NOT NULL,
    "innings_id" UUID NOT NULL,
    "seq" BIGINT NOT NULL,
    "innings_number" SMALLINT NOT NULL,
    "over_number" SMALLINT NOT NULL,
    "legal_ball_in_over" SMALLINT NOT NULL,
    "delivery_index_in_over" SMALLINT NOT NULL,
    "is_legal" BOOLEAN NOT NULL,
    "batter_id" UUID NOT NULL,
    "non_striker_id" UUID NOT NULL,
    "bowler_id" UUID NOT NULL,
    "batting_runs" SMALLINT NOT NULL DEFAULT 0,
    "extra_type" "ExtraType" NOT NULL DEFAULT 'NONE',
    "extra_runs" SMALLINT NOT NULL DEFAULT 0,
    "total_runs" SMALLINT NOT NULL,
    "is_wicket" BOOLEAN NOT NULL DEFAULT false,
    "wicket_type" "WicketType",
    "dismissed_player_id" UUID,
    "score_runs_after" INTEGER NOT NULL,
    "score_wickets_after" SMALLINT NOT NULL,
    "legal_balls_after" INTEGER NOT NULL,
    "event_code" VARCHAR(16) NOT NULL,
    "description" VARCHAR(180) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ball_deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "over_results" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "innings_id" UUID NOT NULL,
    "match_cycle_id" UUID NOT NULL,
    "innings_number" SMALLINT NOT NULL,
    "over_number" SMALLINT NOT NULL,
    "status" "OverResultStatus" NOT NULL,
    "total_runs" INTEGER NOT NULL,
    "actual_bucket" "PredictionBucket",
    "settled_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "over_results_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "predictions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "match_id" VARCHAR(64) NOT NULL,
    "match_cycle_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "innings_number" SMALLINT NOT NULL,
    "over_number" SMALLINT NOT NULL,
    "bucket" "PredictionBucket" NOT NULL,
    "points_awarded" SMALLINT,
    "status" "PredictionStatus" NOT NULL DEFAULT 'PENDING',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "settled_at" TIMESTAMPTZ(6),

    CONSTRAINT "predictions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "chat_messages" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "match_id" VARCHAR(64) NOT NULL,
    "user_id" UUID NOT NULL,
    "text" VARCHAR(500) NOT NULL,
    "moderation_status" "ModerationStatus" NOT NULL DEFAULT 'APPROVED',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "chat_messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_commentary" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "match_id" VARCHAR(64) NOT NULL,
    "seq" BIGINT NOT NULL,
    "ball_delivery_id" UUID NOT NULL,
    "text" VARCHAR(300) NOT NULL,
    "model" VARCHAR(100) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_commentary_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_jobs" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "job_type" "AiJobType" NOT NULL,
    "dedupe_key" VARCHAR(128) NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "AiJobStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" SMALLINT NOT NULL DEFAULT 0,
    "max_attempts" SMALLINT NOT NULL DEFAULT 4,
    "run_after" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "worker_id" VARCHAR(64),
    "lease_until" TIMESTAMPTZ(6),
    "last_error" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ(6),

    CONSTRAINT "ai_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- CreateIndex
CREATE UNIQUE INDEX "teams_code_key" ON "teams"("code");

-- CreateIndex
CREATE UNIQUE INDEX "players_team_id_batting_order_key" ON "players"("team_id", "batting_order");

-- CreateIndex
CREATE UNIQUE INDEX "match_cycles_match_id_cycle_number_key" ON "match_cycles"("match_id", "cycle_number");

-- CreateIndex
CREATE UNIQUE INDEX "match_cycles_id_match_id_key" ON "match_cycles"("id", "match_id");

-- CreateIndex
CREATE UNIQUE INDEX "innings_match_cycle_id_innings_number_key" ON "innings"("match_cycle_id", "innings_number");

-- CreateIndex
CREATE UNIQUE INDEX "innings_id_match_cycle_id_innings_number_key" ON "innings"("id", "match_cycle_id", "innings_number");

-- CreateIndex
CREATE UNIQUE INDEX "ball_deliveries_match_id_seq_key" ON "ball_deliveries"("match_id", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "ball_deliveries_id_match_id_seq_key" ON "ball_deliveries"("id", "match_id", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "ball_deliveries_innings_id_over_number_delivery_index_in_ov_key" ON "ball_deliveries"("innings_id", "over_number", "delivery_index_in_over");

-- CreateIndex
CREATE UNIQUE INDEX "over_results_innings_id_over_number_key" ON "over_results"("innings_id", "over_number");

-- CreateIndex
CREATE INDEX "predictions_match_cycle_id_innings_number_over_number_statu_idx" ON "predictions"("match_cycle_id", "innings_number", "over_number", "status");

-- CreateIndex
CREATE INDEX "predictions_match_id_status_user_id_idx" ON "predictions"("match_id", "status", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "predictions_user_id_match_cycle_id_innings_number_over_numb_key" ON "predictions"("user_id", "match_cycle_id", "innings_number", "over_number");

-- CreateIndex
CREATE INDEX "chat_messages_match_id_created_at_idx" ON "chat_messages"("match_id", "created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "ai_commentary_ball_delivery_id_key" ON "ai_commentary"("ball_delivery_id");

-- CreateIndex
CREATE UNIQUE INDEX "ai_commentary_match_id_seq_key" ON "ai_commentary"("match_id", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "ai_commentary_ball_delivery_id_match_id_seq_key" ON "ai_commentary"("ball_delivery_id", "match_id", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "ai_jobs_dedupe_key_key" ON "ai_jobs"("dedupe_key");

-- AddForeignKey
ALTER TABLE "players" ADD CONSTRAINT "players_team_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "matches" ADD CONSTRAINT "matches_team_a_id_fkey" FOREIGN KEY ("team_a_id") REFERENCES "teams"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "matches" ADD CONSTRAINT "matches_team_b_id_fkey" FOREIGN KEY ("team_b_id") REFERENCES "teams"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "matches" ADD CONSTRAINT "matches_current_cycle_id_fkey" FOREIGN KEY ("current_cycle_id") REFERENCES "match_cycles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "simulator_leases" ADD CONSTRAINT "simulator_leases_match_id_fkey" FOREIGN KEY ("match_id") REFERENCES "matches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "match_cycles" ADD CONSTRAINT "match_cycles_match_id_fkey" FOREIGN KEY ("match_id") REFERENCES "matches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "match_cycles" ADD CONSTRAINT "match_cycles_toss_winner_team_id_fkey" FOREIGN KEY ("toss_winner_team_id") REFERENCES "teams"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "match_cycles" ADD CONSTRAINT "match_cycles_batting_first_team_id_fkey" FOREIGN KEY ("batting_first_team_id") REFERENCES "teams"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "match_cycles" ADD CONSTRAINT "match_cycles_winner_team_id_fkey" FOREIGN KEY ("winner_team_id") REFERENCES "teams"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "innings" ADD CONSTRAINT "innings_match_cycle_id_fkey" FOREIGN KEY ("match_cycle_id") REFERENCES "match_cycles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "innings" ADD CONSTRAINT "innings_batting_team_id_fkey" FOREIGN KEY ("batting_team_id") REFERENCES "teams"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "innings" ADD CONSTRAINT "innings_bowling_team_id_fkey" FOREIGN KEY ("bowling_team_id") REFERENCES "teams"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "innings" ADD CONSTRAINT "innings_striker_id_fkey" FOREIGN KEY ("striker_id") REFERENCES "players"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "innings" ADD CONSTRAINT "innings_non_striker_id_fkey" FOREIGN KEY ("non_striker_id") REFERENCES "players"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "innings" ADD CONSTRAINT "innings_current_bowler_id_fkey" FOREIGN KEY ("current_bowler_id") REFERENCES "players"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "innings" ADD CONSTRAINT "innings_previous_bowler_id_fkey" FOREIGN KEY ("previous_bowler_id") REFERENCES "players"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ball_deliveries" ADD CONSTRAINT "ball_deliveries_match_id_fkey" FOREIGN KEY ("match_id") REFERENCES "matches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ball_deliveries" ADD CONSTRAINT "ball_deliveries_match_cycle_id_match_id_fkey" FOREIGN KEY ("match_cycle_id", "match_id") REFERENCES "match_cycles"("id", "match_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ball_deliveries" ADD CONSTRAINT "ball_deliveries_innings_id_match_cycle_id_innings_number_fkey" FOREIGN KEY ("innings_id", "match_cycle_id", "innings_number") REFERENCES "innings"("id", "match_cycle_id", "innings_number") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ball_deliveries" ADD CONSTRAINT "ball_deliveries_batter_id_fkey" FOREIGN KEY ("batter_id") REFERENCES "players"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ball_deliveries" ADD CONSTRAINT "ball_deliveries_non_striker_id_fkey" FOREIGN KEY ("non_striker_id") REFERENCES "players"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ball_deliveries" ADD CONSTRAINT "ball_deliveries_bowler_id_fkey" FOREIGN KEY ("bowler_id") REFERENCES "players"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ball_deliveries" ADD CONSTRAINT "ball_deliveries_dismissed_player_id_fkey" FOREIGN KEY ("dismissed_player_id") REFERENCES "players"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "over_results" ADD CONSTRAINT "over_results_match_cycle_id_fkey" FOREIGN KEY ("match_cycle_id") REFERENCES "match_cycles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "over_results" ADD CONSTRAINT "over_results_innings_id_match_cycle_id_innings_number_fkey" FOREIGN KEY ("innings_id", "match_cycle_id", "innings_number") REFERENCES "innings"("id", "match_cycle_id", "innings_number") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "predictions" ADD CONSTRAINT "predictions_match_id_fkey" FOREIGN KEY ("match_id") REFERENCES "matches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "predictions" ADD CONSTRAINT "predictions_match_cycle_id_match_id_fkey" FOREIGN KEY ("match_cycle_id", "match_id") REFERENCES "match_cycles"("id", "match_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "predictions" ADD CONSTRAINT "predictions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_match_id_fkey" FOREIGN KEY ("match_id") REFERENCES "matches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_commentary" ADD CONSTRAINT "ai_commentary_match_id_fkey" FOREIGN KEY ("match_id") REFERENCES "matches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_commentary" ADD CONSTRAINT "ai_commentary_ball_delivery_id_match_id_seq_fkey" FOREIGN KEY ("ball_delivery_id", "match_id", "seq") REFERENCES "ball_deliveries"("id", "match_id", "seq") ON DELETE RESTRICT ON UPDATE CASCADE;


-- =====================================================================
-- Reviewed PostgreSQL CHECK constraints & partial index (beyond Prisma DSL)
-- =====================================================================

-- Enforce lowercased, trimmed emails at the database level
ALTER TABLE "users"
  ADD CONSTRAINT "users_email_normalized_chk" CHECK ("email" = LOWER(BTRIM("email")) AND BTRIM("email") <> '');

ALTER TABLE "players"
  ADD CONSTRAINT "players_batting_order_chk" CHECK ("batting_order" BETWEEN 1 AND 11);

ALTER TABLE "matches"
  ADD CONSTRAINT "matches_max_overs_chk" CHECK ("max_overs" > 0),
  ADD CONSTRAINT "matches_last_seq_chk" CHECK ("last_seq" >= 0),
  ADD CONSTRAINT "matches_distinct_teams_chk" CHECK ("team_a_id" <> "team_b_id");

ALTER TABLE "simulator_leases"
  ADD CONSTRAINT "simulator_leases_epoch_chk" CHECK ("fencing_epoch" >= 0);

ALTER TABLE "match_cycles"
  ADD CONSTRAINT "match_cycles_cycle_number_chk" CHECK ("cycle_number" >= 1),
  ADD CONSTRAINT "match_cycles_innings_number_chk" CHECK ("current_innings_number" IN (1, 2));

ALTER TABLE "innings"
  ADD CONSTRAINT "innings_number_chk" CHECK ("innings_number" IN (1, 2)),
  ADD CONSTRAINT "innings_wickets_chk" CHECK ("wickets" BETWEEN 0 AND 10),
  ADD CONSTRAINT "innings_runs_non_negative_chk" CHECK ("total_runs" >= 0 AND "extras_total" >= 0 AND "wides" >= 0 AND "no_balls" >= 0 AND "byes" >= 0 AND "leg_byes" >= 0),
  ADD CONSTRAINT "innings_legal_balls_chk" CHECK ("legal_balls" >= 0),
  ADD CONSTRAINT "innings_distinct_teams_chk" CHECK ("batting_team_id" <> "bowling_team_id");

ALTER TABLE "ball_deliveries"
  ADD CONSTRAINT "ball_deliveries_seq_chk" CHECK ("seq" >= 1),
  ADD CONSTRAINT "ball_deliveries_innings_number_chk" CHECK ("innings_number" IN (1, 2)),
  ADD CONSTRAINT "ball_deliveries_over_number_chk" CHECK ("over_number" >= 1),
  ADD CONSTRAINT "ball_deliveries_delivery_idx_chk" CHECK ("delivery_index_in_over" >= 1),
  ADD CONSTRAINT "ball_deliveries_legal_ball_chk" CHECK ("legal_ball_in_over" BETWEEN 0 AND 6),
  ADD CONSTRAINT "ball_deliveries_runs_chk" CHECK ("batting_runs" >= 0 AND "extra_runs" >= 0 AND "total_runs" = "batting_runs" + "extra_runs"),
  ADD CONSTRAINT "ball_deliveries_wicket_chk" CHECK (
    ("is_wicket" = false AND "wicket_type" IS NULL AND "dismissed_player_id" IS NULL)
    OR ("is_wicket" = true AND "wicket_type" IS NOT NULL)
  ),
  ADD CONSTRAINT "ball_deliveries_score_after_chk" CHECK ("score_runs_after" >= 0 AND "score_wickets_after" BETWEEN 0 AND 10 AND "legal_balls_after" >= 0);

ALTER TABLE "over_results"
  ADD CONSTRAINT "over_results_over_number_chk" CHECK ("over_number" >= 1),
  ADD CONSTRAINT "over_results_total_runs_chk" CHECK ("total_runs" >= 0),
  ADD CONSTRAINT "over_results_status_bucket_chk" CHECK (
    ("status" = 'VOIDED' AND "actual_bucket" IS NULL)
    OR ("status" = 'COMPLETED' AND "actual_bucket" IS NOT NULL)
  );

ALTER TABLE "predictions"
  ADD CONSTRAINT "predictions_innings_number_chk" CHECK ("innings_number" IN (1, 2)),
  ADD CONSTRAINT "predictions_over_number_chk" CHECK ("over_number" >= 1),
  ADD CONSTRAINT "predictions_points_chk" CHECK ("points_awarded" IS NULL OR "points_awarded" IN (0, 3, 10));

ALTER TABLE "ai_jobs"
  ADD CONSTRAINT "ai_jobs_attempts_chk" CHECK ("attempts" >= 0 AND "max_attempts" >= 1);

-- Partial index accelerates FOR UPDATE SKIP LOCKED polling & expired-lease recovery
CREATE INDEX "ai_jobs_active_queue_idx"
  ON "ai_jobs" ("status", "run_after")
  WHERE "status" IN ('PENDING', 'PROCESSING');
