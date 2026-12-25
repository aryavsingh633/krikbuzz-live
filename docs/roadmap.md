# Krikbuzz Live — Detailed Implementation Roadmap

> **Workflow rule:** Execute strictly one phase at a time on `main`. Verify and obtain approval before moving to the next phase. Complete all **mandatory** phases (0–11) before optional features (12–13).

| Phase | Name | Priority | Depends On | Primary Stack |
|---|---|---|---|---|
| **0** | Requirement Analysis & System Architecture | Mandatory | — | Docs / Mermaid |
| **1** | Project Initialization & Dev Environment | Mandatory | 0 | Node, npm, TS, React, Vite, React Router DOM, Tailwind, Vitest, Docker (Postgres) |
| **2** | Database Schema & Authentication (M1) | Mandatory | 1 | PostgreSQL, Prisma, Express, bcrypt, JWT |
| **3** | Pure Cricket Scoring Engine (M2) | Mandatory | 1 | Strict TypeScript, Vitest |
| **4** | Always-Live Ball Simulator (M2) | Mandatory — **Complete** | 2, 3 | Node timer, Prisma tx, DB lease |
| **5** | Realtime WebSockets & Replay (M3) | Mandatory — **Complete** | 4 | Native `ws`, PostgreSQL replay |
| **6** | Predictions & Live Leaderboard (M4) | Mandatory — **Complete** | 4, 5 | Prisma tx + constraints, WS events |
| **7** | Fan Chat & AI Moderation (M5) | Mandatory — **Complete** | 2, 5 | In-memory limiter, OpenRouter `fetch`, WS |
| **8** | Async AI Commentary & Ask the Match (M6) | Mandatory — **Complete** | 4, 5 | `ai_jobs` (`SKIP LOCKED`), Groq/OpenRouter `fetch` |
| **9** | Complete Responsive Frontend & Integration (M7) | Mandatory — **Complete** | 2, 5, 6, 7, 8 | React, Vite, React Router DOM, Tailwind, Context API, native `ws` |
| **10** | Testing, Security & Performance Verification | Mandatory — **Complete** | 9 | Vitest, `fetch`, 50–500-client WS load, 30-min soak, `ai_usage_events` |
| **11** | AWS EC2 Deployment | Mandatory *(postponed until G1–B3 complete)* | 12, 13 | Ubuntu, Docker Compose, Nginx, Let's Encrypt |
| **12.1** | G1 — Redis Pub/Sub & Horizontal Scaling | Good-to-Have — **Implemented (Pending Review)** | 10 | Redis 7, Pub/Sub, Lua rate limits, multi-instance failover |
| **12.2** | G2 — Grounded AI Innings Summaries | Good-to-Have | 12.1 | `innings_summaries` |
| **13** | Bonus Features (B1, B2, B3) | Optional | 12 | Service Worker, IndexedDB, Web Push, Web Speech API |
| **14** | Final Audit, Docs & Submission | Mandatory | 11 | Entire repo |

---

## Phase-by-Phase Breakdown

### Phase 0 — Requirement Analysis & System Architecture
- **Objective:** Produce complete, minimal planning docs before writing code.
- **Milestones:** Milestones 0.1–0.16 covering requirements, architecture, DB, cricket rules, API contracts, WS replay, predictions, chat, AI, security, testing, deployment, and roadmap.
- **Acceptance Criteria:** All 12 docs under `docs/` created and internally consistent; zero app code or migrations written.
- **Verification:** File review & cross-check against master instructions.
- **Deliverables:** `docs/*.md`.

### Phase 1 — Project Initialization & Dev Environment
- **Objective:** Scaffold clean `frontend/` and `backend/` apps with strict TypeScript, Tailwind, Vitest, `.env.example`, `.gitignore`, and local PostgreSQL Docker Compose.
- **Milestones:** Root repo config, `backend/` Express skeleton + `GET /api/health`, `frontend/` Vite + React + Tailwind shell, local `docker-compose.dev.yml` for Postgres.
- **Acceptance Criteria:** Both apps compile cleanly (`tsc --noEmit`), build succeeds, Vitest runs sample pass, `GET /api/health` returns `{"status":"ok"}`.
- **Verification:** `npm run typecheck`, `npm run build`, `npm test` in both apps; `curl /api/health`.
- **Deliverables:** Working skeleton, `README.md`, `.env.example` files.

### Phase 2 — Database Schema & Authentication (M1)
- **Objective:** Implement Prisma schema, initial migration, idempotent seed (`demo` match, teams, 22 players, admin seed), signup/login, bcrypt, JWT Bearer, and RBAC middleware.
- **Milestones:** Full Prisma schema matching `database-design.md`, migration, `seed.ts`, `auth` module, `auth` & `errorHandler` middleware, `GET /api/auth/me`, auth unit/integration tests.
- **Acceptance Criteria:** All M1 tests pass; public signup cannot assign `ADMIN`; duplicate email → `409`; protected route without token → `401`; non-admin → `403`.
- **Verification:** `npx prisma migrate status`, `npx prisma db seed` (twice for idempotency), `npm test`.
- **Deliverables:** `prisma/schema.prisma`, migration, seed, `auth` module & tests.

### Phase 3 — Pure Cricket Scoring Engine (M2)
- **Objective:** Build zero-I/O pure TypeScript scoring logic covering all rules in `cricket-rules.md`.
- **Milestones:** State types, `applyDelivery()`, batting/bowling stat aggregators, CRR/RRR calculators, over bucket helper, innings/match completion logic, exhaustive Vitest suite.
- **Acceptance Criteria:** 100% edge-case coverage (wides, no-balls, byes, leg-byes, run-outs, maidens, double rotation, incomplete over voiding, CRR/RRR).
- **Verification:** `npm test -- scoring` + `npm run typecheck`.
- **Deliverables:** `backend/src/modules/scoring/` + unit tests.

### Phase 4 — Always-Live Ball Simulator (M2)
- **Objective:** Implement persistent, looping, single-leader simulator generating valid balls every ~2.0s (≤3.0s) with admin step control.
- **Milestones:** `simulator_leases` with fencing epoch, seeded weighted generator, transactional `stepDelivery()`, restart state reconstruction, cycle rollover (no `seq` reset), `GET /api/matches`, `GET /api/matches/:id`, `GET /api/matches/:id/balls?since=seq`, admin `POST /api/matches/:id/simulate`.
- **Acceptance Criteria:** Simulator ticks continuously with 0 clients; `seq` survives restart and cycle rollover; duplicate simulator blocked by transactional lease+fencing; satisfies official ≤ 3.0s delivery interval requirement; `FAN` gets `403` on `/simulate`.
- **Verification:** Automated simulator, restart, cycle rollover, lease & API contract tests.
- **Deliverables:** `modules/simulator/`, `modules/matches/`, integration tests.

### Phase 5 — Realtime WebSocket Communication & Replay (M3)
- **Objective:** Attach native `ws` server on `/ws?matchId=<id>&since=<seq>` with race-free replay, buffering, heartbeats, and slow-client protection.
- **Milestones:** `RealtimePublisher` interface + `InMemoryPublisher`, `ws` upgrade handler with origin/param validation, batched DB replay + synchronous buffer drain, heartbeats, 50-client latency benchmark.
- **Acceptance Criteria:** Zero gaps, zero duplicates, ordered replay during concurrent live balls, 50 clients receive every ball within 1,000 ms.
- **Verification:** Automated WS replay test + 50-client latency test script.
- **Deliverables:** `modules/realtime/`, load/replay tests.

### Phase 6 — Predictions & Live Leaderboard (M4)
- **Objective:** Build concurrency-safe over run-bucket predictions, automatic lock on first ball, idempotent settlement, and live leaderboard broadcasting.
- **Milestones:** `POST /api/matches/:id/predictions`, `GET /api/matches/:id/predictions/me`, `GET /api/matches/:id/leaderboard`, lock-ordered tx with `matches FOR UPDATE`, settlement hook inside `stepDelivery()`, WS `prediction_state` & `leaderboard` events.
- **Acceptance Criteria:** Parallel submit race allows exactly 1 `201` (rest `409`); locked over rejects `409`; 10/3/0 scoring & voided partial overs accurate; duplicate settlement is a no-op.
- **Verification:** Concurrency race, settlement idempotency, and cross-cycle leaderboard tests.
- **Deliverables:** `modules/predictions/` + tests.

### Phase 7 — Fan Chat & AI Moderation (M5)
- **Objective:** Persistent realtime chat with rolling 5/10s rate limit and OpenRouter abuse moderation returning `422`.
- **Milestones:** OpenRouter `fetch` client helper, rolling window rate limiter, moderation prompt + JSON validator, `POST /api/matches/:id/chat`, `GET /api/matches/:id/chat`, WS `chat` broadcast.
- **Acceptance Criteria:** 6th message in 10s → `429` (no AI call); abusive → `422` (not stored/broadcast); provider failure → `503` (fail closed); approved → stored & broadcast.
- **Verification:** Mocked moderation/rate-limit tests + optional live smoke test.
- **Deliverables:** `modules/chat/`, `modules/ai/openrouter.ts`, tests.

### Phase 8 — AI Commentary & Grounded Ask the Match (M6)
- **Objective:** Persistent `ai_jobs` commentary worker (non-blocking, single-ball grounded) + allowlisted Ask the Match pipeline with numeric validation.
- **Milestones:** `commentaryWorker.ts` (short claim tx with `FOR UPDATE SKIP LOCKED` + lease ownership, micro-batching, HTTP outside tx, idempotent persistence, retries, dedupe, backlog logs, WS `commentary`), Ask the Match (`REPEATABLE READ` snapshot + intent classifier + allowlisted SQL queries + entity/relation/numeric validator + deterministic fallback), prompt-injection defense.
- **Acceptance Criteria:** Slow/failing AI never delays live feed; 1 commentary row per ball; unsupported questions refused; fabricated LLM numbers blocked by validator.
- **Verification:** Mocked AI worker, non-blocking timing, grounding, and prompt-injection tests + opt-in live OpenRouter test.
- **Deliverables:** `modules/ai/` + tests.

### Phase 9 — Complete Responsive Frontend & Integration (M7)
- **Objective:** Build polished, mobile-first, accessible React + Tailwind match centre integrated with all REST and WS endpoints.
- **Milestones:** `AuthContext`, `MatchContext`, `useMatchSocket` (backoff + `since=seq` + dedupe + gap fill), Homepage, Login/Signup, Scoreboard + current-over chips, Ball feed + async commentary badge, Batting/Bowling Scorecard, Predictions, Leaderboard, Fan Chat, Ask the Match, Admin panel, loading/empty/error/reconnect UX, ARIA & keyboard pass.
- **Acceptance Criteria:** Zero horizontal overflow (360px→1440px), smooth reconnect recovery, keyboard & screen-reader friendly.
- **Verification:** `tsc --noEmit`, `vite build`, manual browser/mobile/a11y walkthrough.
- **Deliverables:** Complete `frontend/` SPA.

### Phase 10 — Testing, Security & Performance Verification
- **Objective:** Run full regression suite, security audit, DB index verification, and 50-client WS load test under simulated full workload.
- **Milestones:** End-to-end evaluator contract verification script, security checklist audit (auth, RBAC, XSS, CORS, WS origin, secrets, error redaction), `pg_total_relation_size()` storage measurement vs Phase 0 estimates, `npm audit` review, final latency & memory checks.
- **Acceptance Criteria:** Every M1–M7 measurable threshold met with real test output.
- **Verification:** Full `vitest run`, contract check script, 50-client load test, `npm run build` for both apps.
- **Deliverables:** Verified test results & updated docs.

### Phase 11 — AWS EC2 Deployment
- **Objective:** Deploy single-origin production stack on AWS EC2 with Docker Compose, Nginx, Let's Encrypt HTTPS/WSS, and automated backups.
- **Mandatory Pre-Deployment Follow-Up Items (from Phase 8 Audit):**
  - **Durable AI quota accounting:** Replace single-instance in-memory counters (which reset on restart and omit moderation, Ask, and failed calls) with a durable PostgreSQL table (`ai_usage_events` proposed in `docs/database-design.md`) or Redis-backed counters before production deployment.
  - **Continuous commentary capacity:** Groq free tier (`30 RPM`, `1,000 RPD`, `8,000 TPM`, `200,000 TPD`) cannot sustain uninterrupted 24/7 commentary at a 2s simulation cadence (~43,200 deliveries/day, ~8,640 5-ball batches/day). Before deployment, either provision a paid AI provider quota sized for continuous demand or explicitly document and configure an approved sampling/throttling policy that preserves interactive moderation and Ask reserves.
- **Milestones:** Production Dockerfiles, `docker-compose.yml`, `nginx/nginx.conf`, TLS cert setup, backup cron script, public REST + WSS verification, simulator longevity check.
- **Acceptance Criteria:** Public HTTPS `/api/health`, `/api/matches`, `/ws?matchId=demo`, and SPA all work cleanly on single origin; simulator ticks at ≤3s under normal operation 24/7.
- **Verification:** Live public `curl`, WSS replay & 50-client smoke check, container restart recovery test.
- **Deliverables:** Deployed URL + ops notes in `docs/deployment.md`.

### Phase 12 — Good-to-Have Features (G1 & G2)
- **Objective:** Add Redis pub/sub multi-instance WS scaling (G1) and 3-highlight grounded AI innings summaries (G2).
- **Status:**
  - **G1 (Phase 12.1 — Completed, committed `b4fe192`):** Redis Pub/Sub cross-instance transport, `noeviction` + fail-closed Lua rate limits, SHA-256 PII masking, independent-process 50-client benchmark, Redis outage/recovery, and `SIGTERM` leader failover verified.
  - **G2 (Phase 12.2 — Implemented, pending commit):** `innings_summaries` forward-only migration (`20261224140000_add_innings_summaries`), atomic job enqueue, grounded context builder + strict 3-highlight validator, non-starving `AiInningsSummaryWorker` sharing `DurableAiBudgetManager`, `GET /api/matches/:id/innings-summaries`, Redis/WS `innings.summary` event, and accessible `InningsSummaryPanel` UI.

### Phase 13 — Bonus Features (B1, B2, B3)
- **Objective:** Add Wicket Web Push, Offline Scorecard PWA, and Voice Ask the Match.
- **Status:**
  - **B1 (Phase 13.1 — Completed, committed `fd39b7b`):** `web-push`, VAPID generator script, forward-only migration `20261224142000_add_web_push_wicket_notifications`, SSRF-hardened `/api/push/*` API, atomic wicket job enqueue, fenced `PushNotificationWorker`, native `frontend/public/sw.js` (extended for B2), accessible `WicketAlertControl` & `PushSubscriptionsCard` UI, verified manually in Chrome.
  - **B2 (Phase 13.2 — Completed, committed `88caf8f`):** Valid `manifest.webmanifest` + `192x192`/`512x512`/`maskable` PNG icons, Vite build-time `precache-manifest.json` plugin (zero Workbox/`vite-plugin-pwa`), extended single `frontend/public/sw.js` with versioned shell/scorecard caches and strict public-only GET allowlist, `InstallAppButton` (`beforeinstallprompt` + iOS fallback), `useOnlineStatus` offline UX & disabled network actions, and `frontend/src/lib/pwa.test.ts` regression suite.
  - **B3 (Phase 13.3 — Implemented, pending commit):** Native `useSpeechRecognition` + `SpeechRecognitionController` (`en-IN` default, `en-US`/`en-GB`, 30s timeout, single-session fencing, final deduplication), `useSpeechSynthesis` + `SpeechSynthesisController` (single active utterance, `voiceschanged`, echo prevention), extended `AskMatchPanel` with editable transcript review (never auto-submits) & **Listen to Answer** playback, reusing `POST /api/matches/:id/ask`, and `frontend/src/lib/speech.test.ts` regression suite.

### Phase 14 — Final Audit, Documentation & Submission
- **Objective:** Final cleanup, verify zero secrets/junk committed, polish README + demo credentials + architecture notes, and prepare competition submission.
- **Acceptance Criteria:** Fresh-eyes evaluator checklist 100% green on public deployment and GitHub repo.

---

## AI Capacity Hardening (Post-B3, Pre-Final Audit) — Complete
- Contextual innings summary validation fixes (`17.0`/`14.0`/`3.0` overs, innings-2 target phrasing, strict numeric isolation).
- Compact commentary prompt (~72% smaller per-ball input JSON) and compact `{"c":[{"s","t"}]}` output schema with legacy fallback.
- Atomic multi-instance commentary batch claiming (`claimReadyCommentaryBatchAtomic()`), bounded backlog reconciliation (`reconcileMissingCommentaryJobs()`), and safe dry-run recovery CLI (`recover-ai-jobs.ts`).
- Strict interactive quota isolation (`RPM`, `RPD`, `TPM`, `TPD`, `concurrency`) from both `commentary` and `innings_summary`, settlement retries + local 429 cooldown safeguard, calibrated token estimates (`ask=520`, `summary=900`), and opt-in model benchmark script (`benchmark-commentary.ts`).
- Remaining external blocker for 24/7 live commentary: provider free-tier quota (`1,000 RPD` / `200,000 TPD`) remains insufficient; requires approved paid/higher-quota key or approved sampling policy before AWS deployment.
