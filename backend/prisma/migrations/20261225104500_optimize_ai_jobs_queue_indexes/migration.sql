-- Forward-only migration (F-05): Optimize ai_jobs queue lookups under large deferred backlogs.
-- Preserves the existing broad `ai_jobs_active_queue_idx` for general queue queries.
-- Matches exact predicates used in ai-job.repository.ts (COALESCE handles nullable last_error safely).

-- 1. Active/runnable queue index excluding DEFERRED_BACKLOG_PRESSURE rows so active queue counts
--    and runnable batch claims stay O(active) instead of scanning 100k+ deferred rows.
CREATE INDEX "ai_jobs_runnable_queue_idx"
  ON "public"."ai_jobs" ("job_type", ("payload"->>'matchId'), "status", "run_after", "created_at")
  WHERE (
    "status" = 'PROCESSING'::"AiJobStatus"
    OR (
      "status" = 'PENDING'::"AiJobStatus"
      AND COALESCE("last_error", '') <> 'DEFERRED_BACKLOG_PRESSURE'
    )
  );

-- 2. FIFO index dedicated to durable DEFERRED_BACKLOG_PRESSURE commentary rows so bounded
--    promotion reads only the oldest `LIMIT N` rows instead of sequential-scanning the table.
CREATE INDEX "ai_jobs_deferred_backlog_idx"
  ON "public"."ai_jobs" (("payload"->>'matchId'), "created_at" ASC)
  WHERE (
    "job_type" = 'COMMENTARY'::"AiJobType"
    AND "status" = 'PENDING'::"AiJobStatus"
    AND "last_error" = 'DEFERRED_BACKLOG_PRESSURE'
  );
