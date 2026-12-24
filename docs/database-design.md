# Krikbuzz Live — Database Design (Conceptual)

> **Source of Truth:** PostgreSQL managed via Prisma ORM.
> No Prisma migrations are created during Phase 0; this document defines the conceptual schema, constraints, indexes, and transaction boundaries implemented in Phase 2+.

---

## 1. Core Design Principle: Permanent `demo` Match & Looping Cycles

The evaluator contract permanently references match ID `demo` (`GET /api/matches/demo/balls?since=seq`, `/ws?matchId=demo&since=seq`, `POST /api/matches/demo/predictions`), while requiring the match to loop indefinitely **without resetting `seq`**.

We separate **match identity** from **match cycles**:
- `matches` (`id = 'demo'`) holds the permanent match record, team references, and `last_seq` (a monotonically increasing counter that **never resets**).
- `match_cycles` (`cycle_number = 1, 2, 3, ...`) represents one complete simulated match (innings 1 + innings 2 + result).
- `innings`, `ball_deliveries`, `over_results`, and `predictions` belong to a `match_cycle`, while `ball_deliveries` **also** carries `(match_id, seq)` with a `UNIQUE(match_id, seq)` constraint.
- Result: when Cycle 1 ends at `seq = 248`, Cycle 2 starts at `seq = 249` with fresh innings/overs/scores, historical cycles stay intact for auditing/AI queries, and Cycle 2's `(innings=1, over=2)` predictions never collide with Cycle 1's.

---

## 2. Entity-Relationship Diagram

```mermaid
erDiagram
    users ||--o{ predictions : places
    users ||--o{ chat_messages : posts
    teams ||--o{ players : has
    teams ||--o{ matches : plays
    matches ||--o{ match_cycles : loops
    matches ||--o| simulator_leases : locked_by
    matches ||--o{ chat_messages : hosts
    matches ||--o{ ball_deliveries : sequences
    match_cycles ||--o{ innings : contains
    match_cycles ||--o{ predictions : scopes
    innings ||--o{ ball_deliveries : records
    innings ||--o{ over_results : settles
    ball_deliveries ||--o| ai_commentary : explains
    innings ||--o| innings_summaries : summarizes
```

---

### Implemented in Phase 10 Hardening (`20261223195939_add_durable_ai_usage_events`): `ai_usage_events`
Durable single- and multi-instance AI quota ledger backing `DurableAiBudgetManager` across `commentary`, `moderation`, `ask`, failed requests, retries, and unknown outcomes.

- **Table:** `ai_usage_events(id UUID PK, provider VARCHAR(20), feature AiUsageFeature, model VARCHAR(100), outcome AiUsageOutcome, estimated_tokens INT, actual_tokens INT NULL, accounted_tokens INT, status_code SMALLINT NULL, retry_after_ms INT NULL, lease_until TIMESTAMPTZ(6), created_at TIMESTAMPTZ(6), completed_at TIMESTAMPTZ(6) NULL)`.
- **Indexes:** `(provider, created_at DESC)`, `(outcome, lease_until)`.
- **CHECK constraints:** `provider IN ('groq','openrouter')`, non-negative token counts, `status_code` `100..599`, `retry_after_ms >= 0`.
- **Atomic reservation:** Serializes on `pg_advisory_xact_lock(hashtext('ai_budget:' || provider))`, reclaims expired `RESERVED` rows conservatively as `UNKNOWN`, enforces RPM/RPD/TPM/TPD/concurrency + interactive reserves + durable HTTP 429 cooldowns, inserts `RESERVED` and **commits before external HTTP I/O**. Outcome/actual tokens settle in a separate `UPDATE` afterward.
- **Retention:** `pruneExpired(7)` deletes terminal rows (`outcome <> 'RESERVED'`) older than 7 days in bounded 5,000-row batches on startup and hourly.
- **Security:** Never stores API keys, prompts, fan messages, or raw provider response bodies.

### Optional Future Proposal (Not Migrated): Scorecard Cycle Index `ball_deliveries(match_cycle_id, seq)`
Phase 10 `EXPLAIN ANALYZE` showed `getScorecard` filtering by `match_cycle_id` alone performs a `Seq Scan` on `ball_deliveries`. Phase 10 mitigated this immediately with zero migration by filtering `WHERE b.innings_id = ANY($1::uuid[])` (reusing the existing composite index on `ball_deliveries(innings_id, over_number, delivery_index_in_over)`). If multi-cycle analytics queries later filter by `match_cycle_id` directly, consider adding:
```sql
CREATE INDEX CONCURRENTLY ball_deliveries_match_cycle_seq_idx
  ON ball_deliveries (match_cycle_id, seq);
```

---

## 3. Table Specifications

### 3.1 `users`
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | PK | Generated via `gen_random_uuid()` |
| `email` | `VARCHAR(255)` | `UNIQUE NOT NULL` | Stored lowercased & trimmed |
| `password_hash` | `TEXT` | `NOT NULL` | bcrypt hash (never returned in API) |
| `name` | `VARCHAR(100)` | `NOT NULL` | Display name |
| `role` | `ENUM('FAN','ADMIN')` | `NOT NULL DEFAULT 'FAN'` | Public signup **always** forces `'FAN'` |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL` | |

### 3.2 `teams` & `players`
**`teams`**
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | PK | |
| `code` | `VARCHAR(10)` | `UNIQUE NOT NULL` | e.g., `IND`, `AUS` |
| `name` | `VARCHAR(100)` | `NOT NULL` | Full display name |
| `short_name` | `VARCHAR(30)` | `NOT NULL` | Mobile scoreboard label |

**`players`**
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | PK | |
| `team_id` | `UUID` | `FK -> teams.id NOT NULL` | |
| `name` | `VARCHAR(100)` | `NOT NULL` | |
| `role` | `ENUM('BATTER','BOWLER','ALL_ROUNDER','WK')` | `NOT NULL` | |
| `batting_order` | `SMALLINT` | `NOT NULL` | `1..11`; `UNIQUE(team_id, batting_order)` |
| `can_bowl` | `BOOLEAN` | `NOT NULL DEFAULT false` | Used by simulator bowler rotation |

### 3.3 `matches`
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `VARCHAR(64)` | PK | Permanent `'demo'` for evaluator demo match |
| `title` | `VARCHAR(120)` | `NOT NULL` | e.g., `"IND vs AUS — Simulated T20"` |
| `is_simulated` | `BOOLEAN` | `NOT NULL DEFAULT true` | Explicitly flags simulated demo data |
| `team_a_id` | `UUID` | `FK -> teams.id NOT NULL` | |
| `team_b_id` | `UUID` | `FK -> teams.id NOT NULL` | |
| `max_overs` | `SMALLINT` | `NOT NULL DEFAULT 20` | T20 default |
| `last_seq` | `BIGINT` | `NOT NULL DEFAULT 0` | **NEVER RESET.** Incremented atomically inside delivery tx |
| `current_cycle_id` | `UUID` | `FK -> match_cycles.id NULL` | Pointer to active cycle |
| `sim_enabled` | `BOOLEAN` | `NOT NULL DEFAULT true` | Admin pause/resume flag |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | |

### 3.4 `simulator_leases`
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `match_id` | `VARCHAR(64)` | PK, `FK -> matches.id` | One lease row per simulated match |
| `owner_id` | `VARCHAR(64)` | `NOT NULL` | Process UUID |
| `fencing_epoch` | `BIGINT` | `NOT NULL DEFAULT 0` | Incremented on every ownership takeover |
| `lease_until` | `TIMESTAMPTZ` | `NOT NULL` | TTL (e.g., `NOW() + 10s`), renewed every tick |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL` | |

### 3.5 `match_cycles`
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | PK | |
| `match_id` | `VARCHAR(64)` | `FK -> matches.id NOT NULL` | |
| `cycle_number` | `INTEGER` | `NOT NULL` | `1, 2, 3...`; `UNIQUE(match_id, cycle_number)` |
| `status` | `ENUM('LIVE','COMPLETED')` | `NOT NULL` | |
| `current_innings_number` | `SMALLINT` | `NOT NULL DEFAULT 1` | `1` or `2` |
| `toss_winner_team_id` | `UUID` | `FK -> teams.id NOT NULL` | |
| `batting_first_team_id` | `UUID` | `FK -> teams.id NOT NULL` | |
| `winner_team_id` | `UUID` | `FK -> teams.id NULL` | Null if tie or in progress |
| `result_summary` | `VARCHAR(200)` | `NULL` | e.g., `"IND won by 5 wickets (8 balls left)"` |
| `started_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | |
| `completed_at` | `TIMESTAMPTZ` | `NULL` | |

### 3.6 `innings`
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | PK | |
| `match_cycle_id` | `UUID` | `FK -> match_cycles.id NOT NULL` | |
| `innings_number` | `SMALLINT` | `NOT NULL` | `1` or `2`; `UNIQUE(match_cycle_id, innings_number)` |
| `batting_team_id` | `UUID` | `FK -> teams.id NOT NULL` | |
| `bowling_team_id` | `UUID` | `FK -> teams.id NOT NULL` | |
| `status` | `ENUM('LIVE','COMPLETED')` | `NOT NULL` | |
| `total_runs` | `INTEGER` | `NOT NULL DEFAULT 0` | Denormalized cache updated in tx |
| `wickets` | `SMALLINT` | `NOT NULL DEFAULT 0` | `0..10` |
| `legal_balls` | `INTEGER` | `NOT NULL DEFAULT 0` | `0..120` (for T20) |
| `extras_total` | `INTEGER` | `NOT NULL DEFAULT 0` | wides + no-balls + byes + leg-byes |
| `wides` / `no_balls` / `byes` / `leg_byes` | `INTEGER` | `NOT NULL DEFAULT 0` | Breakdown for Ask the Match & scorecard |
| `target_runs` | `INTEGER` | `NULL` | Set for innings 2 (`innings1.total_runs + 1`) |
| `striker_id` | `UUID` | `FK -> players.id NULL` | Current on-strike batter |
| `non_striker_id` | `UUID` | `FK -> players.id NULL` | Current non-striker |
| `current_bowler_id` | `UUID` | `FK -> players.id NULL` | Current bowler |
| `previous_bowler_id` | `UUID` | `FK -> players.id NULL` | Enforces no consecutive overs |
| `completed_at` | `TIMESTAMPTZ` | `NULL` | |

> **Why store denormalized totals on `innings`?** Re-summing every ball on every scoreboard read slows down under load. Updating `innings` atomically inside the exact same transaction as inserting `ball_deliveries` keeps reads O(1) while preserving 100% consistency. Detailed batting/bowling player lines are computed from `ball_deliveries` (indexed on `innings_id`) — at ≤130 deliveries per innings, aggregation takes <1 ms!

### 3.7 `ball_deliveries`
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | PK | |
| `match_id` | `VARCHAR(64)` | `FK -> matches.id NOT NULL` | Denormalized for fast WS replay & API |
| `match_cycle_id` | `UUID` | `FK -> match_cycles.id NOT NULL` | |
| `innings_id` | `UUID` | `FK -> innings.id NOT NULL` | |
| `seq` | `BIGINT` | `NOT NULL` | **`UNIQUE(match_id, seq)`** — monotonic forever |
| `innings_number` | `SMALLINT` | `NOT NULL` | `1` or `2` |
| `over_number` | `SMALLINT` | `NOT NULL` | **1-indexed (`1..20`)** |
| `legal_ball_in_over` | `SMALLINT` | `NOT NULL` | `1..6` for legal balls; `0` or prior ball # for wides/no-balls |
| `delivery_index_in_over` | `SMALLINT` | `NOT NULL` | `1, 2, 3...` including wides/no-balls (`UNIQUE(innings_id, over_number, delivery_index_in_over)`) |
| `is_legal` | `BOOLEAN` | `NOT NULL` | `false` for wide / no-ball |
| `batter_id` | `UUID` | `FK -> players.id NOT NULL` | Batter facing delivery |
| `non_striker_id` | `UUID` | `FK -> players.id NOT NULL` | |
| `bowler_id` | `UUID` | `FK -> players.id NOT NULL` | |
| `batting_runs` | `SMALLINT` | `NOT NULL DEFAULT 0` | Runs credited to batter |
| `extra_type` | `ENUM('NONE','WIDE','NO_BALL','BYE','LEG_BYE')` | `NOT NULL DEFAULT 'NONE'` | |
| `extra_runs` | `SMALLINT` | `NOT NULL DEFAULT 0` | Total extra runs on this delivery |
| `total_runs` | `SMALLINT` | `NOT NULL` | `batting_runs + extra_runs` |
| `is_wicket` | `BOOLEAN` | `NOT NULL DEFAULT false` | |
| `wicket_type` | `ENUM('BOWLED','CAUGHT','LBW','RUN_OUT','STUMPED')` | `NULL` | Null when `is_wicket = false` |
| `dismissed_player_id` | `UUID` | `FK -> players.id NULL` | May be non-striker on run-out |
| `score_runs_after` | `INTEGER` | `NOT NULL` | Snapshot for O(1) feed & WS replay |
| `score_wickets_after` | `SMALLINT` | `NOT NULL` | |
| `legal_balls_after` | `INTEGER` | `NOT NULL` | |
| `event_code` | `VARCHAR(16)` | `NOT NULL` | Compact chip: `0`, `1`, `4`, `6`, `W`, `Wd`, `Nb`, `1b` |
| `description` | `VARCHAR(180)` | `NOT NULL` | Deterministic factual summary |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Used for latency & ordering audit |

### 3.8 `over_results`
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | PK | |
| `innings_id` | `UUID` | `FK -> innings.id NOT NULL` | |
| `match_cycle_id` | `UUID` | `FK -> match_cycles.id NOT NULL` | |
| `innings_number` | `SMALLINT` | `NOT NULL` | |
| `over_number` | `SMALLINT` | `NOT NULL` | **1-indexed**; `UNIQUE(innings_id, over_number)` |
| `status` | `ENUM('COMPLETED','VOIDED')` | `NOT NULL` | `VOIDED` if innings ended mid-over |
| `total_runs` | `INTEGER` | `NOT NULL` | Sum of `total_runs` (bat + extras) in that over |
| `actual_bucket` | `ENUM('0-5','6-10','11+')` | `NULL` | Null if `VOIDED` |
| `settled_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Idempotent anchor: row exists = settled |

### 3.9 `predictions`
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | PK | |
| `match_id` | `VARCHAR(64)` | `FK -> matches.id NOT NULL` | Fast match-level leaderboard lookup |
| `match_cycle_id` | `UUID` | `FK -> match_cycles.id NOT NULL` | Resolved server-side to active cycle |
| `user_id` | `UUID` | `FK -> users.id NOT NULL` | |
| `innings_number` | `SMALLINT` | `NOT NULL` | `1` or `2` |
| `over_number` | `SMALLINT` | `NOT NULL` | `1..20` |
| `bucket` | `ENUM('0-5','6-10','11+')` | `NOT NULL` | |
| `points_awarded` | `SMALLINT` | `NULL` | `NULL` until settled; `0`, `3`, or `10` |
| `status` | `ENUM('PENDING','SETTLED','VOIDED')` | `NOT NULL DEFAULT 'PENDING'` | |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | |
| `settled_at` | `TIMESTAMPTZ` | `NULL` | |

- **Unique Constraint:** `UNIQUE(user_id, match_cycle_id, innings_number, over_number)` — strictly guarantees at most one prediction per fan per over per cycle even under simultaneous HTTP requests.

### 3.10 `chat_messages`
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | PK | |
| `match_id` | `VARCHAR(64)` | `FK -> matches.id NOT NULL` | |
| `user_id` | `UUID` | `FK -> users.id NOT NULL` | |
| `text` | `VARCHAR(500)` | `NOT NULL` | Plain text only; escaped by React |
| `moderation_status` | `ENUM('APPROVED')` | `NOT NULL DEFAULT 'APPROVED'` | Rejected `422` messages are never stored |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | |

### 3.11 `ai_commentary`
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | PK | |
| `match_id` | `VARCHAR(64)` | `FK -> matches.id NOT NULL` | |
| `seq` | `BIGINT` | `NOT NULL` | `UNIQUE(match_id, seq)` — prevents duplicates |
| `ball_delivery_id` | `UUID` | `UNIQUE FK -> ball_deliveries.id NOT NULL` | |
| `text` | `VARCHAR(300)` | `NOT NULL` | Single validated commentary line |
| `model` | `VARCHAR(100)` | `NOT NULL` | Actual OpenRouter model slug |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | |

### 3.12 `ai_jobs` (Persistent Async Queue)
| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | PK | |
| `job_type` | `ENUM('COMMENTARY','INNINGS_SUMMARY')` | `NOT NULL` | |
| `dedupe_key` | `VARCHAR(128)` | `UNIQUE NOT NULL` | e.g., `commentary:demo:142` or `summary:<inningsId>` |
| `payload` | `JSONB` | `NOT NULL` | Only minimal grounded input data needed |
| `status` | `ENUM('PENDING','PROCESSING','DONE','FAILED')` | `NOT NULL DEFAULT 'PENDING'` | |
| `attempts` | `SMALLINT` | `NOT NULL DEFAULT 0` | |
| `max_attempts` | `SMALLINT` | `NOT NULL DEFAULT 4` | |
| `run_after` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Exponential backoff scheduling |
| `worker_id` | `VARCHAR(64)` | `NULL` | Process UUID owning current processing lease |
| `fencing_epoch` | `BIGINT` | `NOT NULL DEFAULT 0` | Monotonically incremented on every claim; prevents stale workers from overwriting newer claims even when `worker_id` is reused |
| `lease_until` | `TIMESTAMPTZ` | `NULL` | Lease expiry; replaces ambiguous `locked_at` timeout |
| `last_error` | `TEXT` | `NULL` | Truncated error info (no API keys!) |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | |
| `completed_at` | `TIMESTAMPTZ` | `NULL` | |

### 3.13 `innings_summaries` (G2 — Phase 12.2 Applied)
Applied via forward-only migration `20261224140000_add_innings_summaries` (preserving all four existing migrations and historical data; also adds `'innings_summary'` to `AiUsageFeature`).

| Column | Type | Constraints | Notes |
|---|---|---|---|
| `id` | `UUID` | PK | |
| `match_id` | `VARCHAR(64)` | `FK -> matches.id` (`RESTRICT`) | |
| `match_cycle_id` | `UUID` | Composite FK -> `match_cycles(id, match_id)` | |
| `innings_id` | `UUID` | `UNIQUE`, composite FK -> `innings(id, match_cycle_id, innings_number)` | Exactly 1 canonical summary per completed innings |
| `innings_number` | `SMALLINT` | `CHECK (innings_number IN (1, 2))` | `UNIQUE(match_cycle_id, innings_number)` |
| `terminal_seq` | `BIGINT` | `CHECK (terminal_seq >= 1)` | Immutable terminal ball sequence |
| `highlights` | `JSONB` | `CHECK (jsonb_typeof = 'array' AND jsonb_array_length = 3)` | Exactly 3 validated `{ factId, category, title, description, factLine }` highlights |
| `snapshot` | `JSONB` | `CHECK (jsonb_typeof = 'object')` | Compact grounded stats snapshot |
| `provider` | `VARCHAR(20)` | `CHECK (btrim <> '')` | Configured provider (`groq` / `openrouter`) |
| `model` | `VARCHAR(100)` | `CHECK (btrim <> '')` | Model slug used |
| `generated_at` | `TIMESTAMPTZ(6)` | `DEFAULT CURRENT_TIMESTAMP` | |

- Index: `(match_id, match_cycle_id, innings_number)` for fast current & historical cycle retrieval.
- Uniqueness: `UNIQUE(innings_id)`, `UNIQUE(match_cycle_id, innings_number)`, `UNIQUE(innings_id, match_cycle_id, innings_number)`.
- Durable `ai_jobs`: uses existing `job_type = 'INNINGS_SUMMARY'` with deterministic `dedupe_key = 'innings-summary:<inningsId>'`, enqueued atomically inside the completing delivery transaction (never orphan jobs on rollback).

### 3.14 Web Push Wicket Notifications (B1 — Phase 13.1 Applied)
Applied via forward-only migration `20261224142000_add_web_push_wicket_notifications` (verified on `krikbuzz_dev`, `krikbuzz_test`, and fresh DB; all 5 earlier migrations preserved):
- **`push_subscriptions`:** multi-device subscriptions per user (`ON DELETE CASCADE`), unique HTTPS `endpoint` (`CHECK endpoint LIKE 'https://%' AND char_length <= 2048`), `p256dh`, `auth`, optional sanitized `user_agent`, `status` (`ACTIVE|DISABLED|EXPIRED`), `last_success_at`.
- **`push_match_preferences`:** per-subscription match alert toggle (`UNIQUE(subscription_id, match_id)`), persisting across match cycles on permanent match IDs.
- **`push_notification_jobs`:** decoupled from AI quotas; composite FKs to `match_cycles` and `ball_deliveries(id, match_id, seq)`; unique `dedupe_key = 'wicket-push:<ballDeliveryId>'`; `worker_id` + `fencing_epoch` + `lease_until` + `expires_at` (5 min default prevents stale alerts); partial active queue index.
- **`push_notification_deliveries`:** per-`(job_id, subscription_id)` unique tracking (`PENDING|ACCEPTED|EXPIRED_SUB|FAILED`), HTTP status code, retry schedule, and acceptance timestamp.

---

## 4. Critical Indexes

| Table | Index | Purpose |
|---|---|---|
| `ball_deliveries` | `UNIQUE(match_id, seq)` | Fast ordered replay `WHERE match_id = $1 AND seq > $2 ORDER BY seq ASC` |
| `ball_deliveries` | `(innings_id, over_number, delivery_index_in_over)` UNIQUE | Scorecard aggregation & over total calculation |
| `predictions` | `UNIQUE(user_id, match_cycle_id, innings_number, over_number)` | Enforces 1 prediction per fan per over |
| `predictions` | `(match_cycle_id, innings_number, over_number, status)` | Fast settlement lookup at end of over |
| `predictions` | `(match_id, status, user_id)` | Fast match-level leaderboard aggregation |
| `chat_messages` | `(match_id, created_at DESC)` | Recent chat history load |
| `ai_jobs` | `(status, run_after) WHERE status IN ('PENDING','PROCESSING')` | Partial index for fast `FOR UPDATE SKIP LOCKED` polling & lease recovery |
| `match_cycles` | `UNIQUE(match_id, cycle_number)` | Ordered cycle history |

---

## 5. Transaction Boundaries

| Operation | Isolation / Locking | Atomic Steps |
|---|---|---|
| **Record Delivery (Simulator / Admin Step)** | `READ COMMITTED` + lock `matches` row `FOR UPDATE` | 1. Lock `matches` row `FOR UPDATE`<br>2. For auto-sim, verify `simulator_leases` row matches `owner_id`, `fencing_epoch`, and `lease_until > NOW()` **inside this same transaction** (abort/rollback if stale!)<br>3. Increment `matches.last_seq`<br>4. Insert `ball_deliveries`<br>5. Update `innings` totals & crease players<br>6. If over finished (6 legal balls): insert `over_results` (`ON CONFLICT DO NOTHING`) & settle `PENDING` predictions<br>7. If innings ended: mark innings `COMPLETED`, void partial over (if any), enqueue optional G2 job; start innings 2 or complete `match_cycle`<br>8. Enqueue `ai_jobs` (`COMMENTARY`) with `ON CONFLICT (dedupe_key) DO NOTHING`<br>9. **COMMIT** → *only then* broadcast WS events |
| **Submit Prediction** | `READ COMMITTED` + lock `matches` row `FOR UPDATE` | 1. Lock `matches` row (`FOR UPDATE`, matching delivery tx lock order)<br>2. Resolve active `match_cycle` and target `innings`<br>3. Assert NO delivery exists yet for `(innings_id, over_number)` (over has not started — checks wides/no-balls too!)<br>4. Insert `predictions` (unique constraint catches duplicate fan submits → map `P2002` to `409 Conflict`)<br>5. **COMMIT** |
| **Claim AI Job(s)** | Short tx (`FOR UPDATE SKIP LOCKED`) | 1. Select up to `batchSize` eligible `PENDING` rows (`run_after <= NOW()`) or expired `PROCESSING` rows (`lease_until < NOW()`)<br>2. Set `status = 'PROCESSING'`, `worker_id = $self`, `fencing_epoch = fencing_epoch + 1`, `lease_until = NOW() + 60s`, `attempts += 1`<br>3. **COMMIT immediately** (never hold DB tx/locks during OpenRouter HTTP call!) |
| **Complete AI Job** | Short tx | 1. Verify row still matches `worker_id = $self AND fencing_epoch = $epoch AND status = 'PROCESSING'` (prevents stale worker overwriting recovered job even if `worker_id` is reused)<br>2. Insert `ai_commentary` (`ON CONFLICT (match_id, seq) DO NOTHING`)<br>3. Update `ai_jobs` to `DONE`, `lease_until = NULL`, `completed_at = NOW()`<br>4. **COMMIT** → broadcast WS `commentary` |
| **Ask the Match Snapshot** | `REPEATABLE READ READ ONLY` | 1. Execute all allowlisted read queries for the question inside one consistent snapshot so score, batter stats, and run rates never disagree mid-delivery<br>2. **COMMIT** (read-only) before optional LLM phrasing call |

> **Deadlock prevention rule:** Every transaction that locks both `matches` and `innings` **always acquires `matches` first, then `innings`**. Consistent lock ordering prevents PostgreSQL deadlocks under concurrency.

---

## 6. Leaderboard Calculation & Historical Preservation

- **Default leaderboard (`GET /api/matches/:id/leaderboard`):**
  ```sql
  SELECT u.id AS user_id, u.name,
         COALESCE(SUM(p.points_awarded), 0)::int AS points,
         COUNT(p.id) FILTER (WHERE p.status = 'SETTLED')::int AS settled_predictions,
         COUNT(p.id) FILTER (WHERE p.points_awarded = 10)::int AS exact_hits,
         COUNT(p.id) FILTER (WHERE p.points_awarded = 3)::int AS adjacent_hits
  FROM predictions p
  JOIN users u ON u.id = p.user_id
  WHERE p.match_id = $1 AND p.status = 'SETTLED'
  GROUP BY u.id, u.name
  ORDER BY points DESC, exact_hits DESC, settled_predictions ASC, u.name ASC;
  ```
- **Tie-breaking:** higher `points` → more `exact_hits` (10-pt predictions) → fewer `settled_predictions` (better accuracy) → alphabetical `name`.
- **Cycle-scoped option (`?scope=cycle`):** adds `AND p.match_cycle_id = $currentCycleId`.
- **Historical retention:** Past `match_cycles`, `innings`, `ball_deliveries`, `over_results`, and `predictions` are **never deleted** during evaluation. Storage growth and safe retention for completed `ai_jobs` are detailed in [`deployment.md`](./deployment.md) §2.

---

## 7. Phase 4 Forward-Only Schema Migration (Applied)

Applied via `backend/prisma/migrations/20261222154356_add_lossless_delivery_fields_and_hit_wicket/migration.sql` (verified on `krikbuzz_dev`, `krikbuzz_test`, and a fresh empty database). Supports **lossless deterministic replay** of the Phase 3 scoring engine and O(1) restart recovery without modifying either existing Phase 2 migration:

| Target | Column / Enum Change | Type & Default | Constraint / Compatibility |
|---|---|---|---|
| `WicketType` enum | Add value `HIT_WICKET` | Enum value | Backwards-compatible; matches MCC Law 35 engine support |
| `ball_deliveries` | `wide_runs`, `no_ball_runs`, `bye_runs`, `leg_bye_runs` | `SMALLINT NOT NULL DEFAULT 0` | `ball_deliveries_extra_split_chk` (all `>= 0` and sum = `extra_runs`) + `ball_deliveries_extra_mutex_chk` (mutual exclusion & combined `NO_BALL` + bye/leg-bye validity) |
| `ball_deliveries` | `is_boundary` | `BOOLEAN NOT NULL DEFAULT false` | `ball_deliveries_boundary_chk` — distinguishes boundary 4s/6s from all-run 4s |
| `ball_deliveries` | `completed_runs` | `SMALLINT NOT NULL DEFAULT 0` | `ball_deliveries_completed_runs_chk` (`>= 0`) — preserves physical crossings for lossless run-out/wide replay |
| `ball_deliveries` | `incoming_batter_id` | `UUID NULL` | `FK -> players.id ON DELETE RESTRICT`; `ball_deliveries_incoming_batter_chk` (`NULL` when `is_wicket = false`; nullable on 10th wicket) |
| `innings` | `is_free_hit` | `BOOLEAN NOT NULL DEFAULT false` | O(1) free-hit state on restart recovery (also replayable from `ball_deliveries`) |

*Measured sample vs. daily projection (Phase 4, `krikbuzz_test`, `n = 69` real simulated deliveries):*
- **Measured heap payload (`pg_column_size`):** `243.1 bytes/row` (`ball_deliveries` relation heap `24,576 B` = 3 pages, indexes `65,536 B` across 4 B-tree indexes, total `114,688 B`).
- **Estimated daily growth at ~43,200 deliveries/day (2s cadence):** ~`11.9 MB/day` heap (incl. ~24B tuple header/alignment) + ~`9–15 MB/day` indexes = **~`21–30 MB/day` total** (plus `<1 MB/day` for `over_results`, `innings`, `match_cycles`). Estimate only — re-measure on production EC2 after sustained multi-day traffic.

*Impact on official API contracts:* **Zero breaking changes** — all additions are additive internal columns/enum values; official JSON keys remain preserved.
