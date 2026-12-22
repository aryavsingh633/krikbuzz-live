# Krikbuzz Live — Requirements & Traceability

> **Scope:** Phase 0 planning artifact for *India AI Open Round 2 — Full Stack Developer (Build)*.
> Mandatory requirements (M1–M7) take strict priority over Good-to-Have (G1–G2) and Bonus features.

---

## 1. Requirement Categories

| Tier | IDs | Implementation Timing |
|---|---|---|
| **Mandatory (100 pts)** | M1–M7 | Phases 1–11 (required for competition evaluation) |
| **Good-to-Have** | G1 (Redis multi-instance WS), G2 (AI innings summary) | Phase 12 (only after M1–M7 pass verification) |
| **Bonus** | B1 (Wicket Web Push), B2 (Offline Scorecard PWA), B3 (Voice Ask the Match) | Phase 13 (only after Phase 12) |

---

## 2. Requirement Traceability Matrix

| Req ID | Requirement Summary | Priority / Pts | Primary Modules | API / WS Endpoints | DB Entities | Acceptance Criteria | Automated / Manual Tests |
|---|---|---|---|---|---|---|---|
| **M1.1** | Secure signup & login with bcrypt + JWT Bearer | Mandatory (10) | `backend/src/modules/auth` | `POST /api/auth/signup`, `POST /api/auth/login` | `users` | Passwords stored as salted bcrypt hashes; valid JWT returned; invalid creds return `401`; duplicate email returns `409` | Auth unit + API contract tests |
| **M1.2** | Fan & Admin roles; server-side RBAC | Mandatory (10) | `backend/src/middleware/auth.ts`, `auth` module | All protected routes; `POST /api/matches/:id/simulate` | `users.role` | Public signup ignores any supplied `role` field and always assigns `FAN`; non-admin calling admin route gets `403`; missing/invalid token gets `401` | RBAC privilege-escalation & endpoint tests |
| **M2.1** | Persist every delivery with monotonic `seq` | Mandatory (12) | `backend/src/modules/matches`, `simulator` | `GET /api/matches`, `GET /api/matches/:id/balls?since=seq` | `matches`, `match_cycles`, `innings`, `ball_deliveries` | Demo match permanently uses ID `demo`; `seq` strictly increases across restarts and match cycles; DB persisted before WS broadcast | Persistence + restart recovery + cycle rollover tests |
| **M2.2** | Accurate cricket scoring (runs, wickets, overs, extras, RR) | Mandatory (12) | `backend/src/modules/scoring` (pure TS) | `GET /api/matches`, `GET /api/matches/:id/balls`, WS `ball` | `innings`, `ball_deliveries`, `teams`, `players` | Wides/no-balls add extra run & do NOT increment legal balls/overs; batting/bowling stats, CRR, RRR, wickets, innings completion & results match rules | Exhaustive pure-TS Vitest scoring suite |
| **M2.3** | Always-running simulator (≤3s interval under normal ops, loops forever) | Mandatory (12) | `backend/src/modules/simulator` | Background worker; admin `POST /api/matches/:id/simulate` | `matches`, `simulator_leases`, `match_cycles`, `innings`, `ball_deliveries` | Configurable 2.0s target; ≤3.0s normal-operation interval; runs with 0 WS clients; single leader via DB lease + fencing epoch; auto-starts new cycle on match end | Simulator lifecycle, interval monitoring, lease fencing & recovery tests |
| **M3.1** | Native WebSocket live delivery fan-out | Mandatory (20) | `backend/src/modules/realtime` (`ws`) | `/ws?matchId=<id>&since=<seq>` | `ball_deliveries` | Native `ws` only (no Socket.IO); every `ball` event includes `type: "ball"` and integer `seq`; ≥50 concurrent clients receive each ball within 1,000 ms | 50-client WS latency & load test script |
| **M3.2** | Ordered reconnect replay without gaps/duplicates | Mandatory (20) | `backend/src/modules/realtime`, `frontend/src/hooks/useMatchSocket.ts` | `/ws?matchId=<id>&since=<seq>` | `ball_deliveries` | Client reconnecting with `since=N` receives all balls `seq > N` ascending before any live ball; buffering prevents races, gaps, duplicates, out-of-order delivery | Disconnect/reconnect replay + concurrent-ball race test |
| **M4.1** | Over run-bucket predictions (`0-5`, `6-10`, `11+`) | Mandatory (15) | `backend/src/modules/predictions` | `POST /api/matches/:id/predictions` | `predictions`, `match_cycles`, `innings` | Only upcoming/unstarted over accepted; max 1 prediction per fan per over per cycle; locked once first delivery of over begins; concurrency-safe via DB constraint + tx | Concurrency race test (parallel submits & simultaneous over start) |
| **M4.2** | Scoring (10 exact, 3 adjacent, 0 else) & live leaderboard | Mandatory (15) | `backend/src/modules/predictions`, `simulator` | `GET /api/matches/:id/leaderboard`, WS `leaderboard` | `over_results`, `predictions`, `users` | `0-5`↔`6-10`↔`11+` adjacency; settled once per completed over inside tx (idempotent); leaderboard reflects live totals across clients | Scoring matrix, idempotency & duplicate-settlement tests |
| **M5.1** | Persistent realtime fan chat with rate limit | Mandatory (10) | `backend/src/modules/chat` | `POST /api/matches/:id/chat`, `GET /api/matches/:id/chat`, WS `chat` | `chat_messages` | Auth required; persisted before WS broadcast; rolling 5 msgs / 10s per fan (6th returns `429`); XSS-safe rendering | Rate-limit boundary & persistence/broadcast tests |
| **M5.2** | AI abuse moderation returning HTTP 422 | Mandatory (10) | `backend/src/modules/chat`, `ai` | `POST /api/matches/:id/chat` | `chat_messages` | Abusive messages rejected with `422` and NOT persisted or broadcast; moderation outage fails closed (`503`) | Mocked moderation (allow/422/503) + live OpenRouter smoke test |
| **M6.1** | Async grounded AI commentary (1 line per ball) | Mandatory (18) | `backend/src/modules/ai` | WS `commentary`, `GET /api/matches/:id/balls` | `ai_commentary`, `ai_jobs` | Real AI-generated line per ball (micro-batched allowed); uses only that ball's data; never blocks live feed; retries on failure; no duplicate commentary per `(match_id, seq)`; deterministic fallback is NOT treated as satisfying M6.1 | Async worker, batching, retry, deduplication & non-blocking timing tests |
| **M6.2** | Grounded Ask the Match AI | Mandatory (18) | `backend/src/modules/ai` | `POST /api/matches/:id/ask` | `match_cycles`, `innings`, `ball_deliveries`, `predictions`, `players` | Intent allowlist + parameterized DB queries (no LLM SQL); verifies every number against DB facts; refuses unsupported questions; resists prompt injection | Grounding, refusal, numeric validator & prompt-injection tests |
| **M7.1** | Mobile-first responsive accessible UI | Mandatory (15) | `frontend/src/*` | All REST + WS | N/A | Clean mobile-first layout (360px→1440px+); loading/empty/error states; keyboard navigation; ARIA labels & live regions; disconnect/reconnect indicator | Manual responsive, keyboard & screen-reader checklist |
| **M7.2** | Engineering quality, tests, docs, Git hygiene | Mandatory (15) | Entire repo | `GET /api/health` | All | Strict TypeScript, modular separation, automated Vitest suite, accurate docs & `.env.example`, meaningful phase commits on `main` | `tsc`, lint/build, `vitest run` |
| **G1** | Multi-instance WS scaling with Redis pub/sub | Good-to-Have | `backend/src/modules/realtime` | `/ws` across 2 backend instances | N/A (+ Redis pub/sub) | Two backend replicas share broadcast events so clients connected to instance A receive balls/chat committed on instance B | Multi-instance integration test (Phase 12) |
| **G2** | AI innings summary (3 grounded highlights) | Good-to-Have | `backend/src/modules/ai` | `GET /api/matches/:id/summary`, WS `innings_summary` | `ai_jobs`, `innings_summaries` (Phase 12) | Generates exactly 3 grounded highlights after innings ends; numeric validation prevents invented stats | Mocked + live summary test (Phase 12) |
| **B1** | Wicket Web Push notifications | Bonus | `frontend/public/sw.js`, `backend` push module | Push subscribe endpoint | `push_subscriptions` (Phase 13) | Opt-in browser push alert sent when wicket falls | Manual browser verification (Phase 13) |
| **B2** | Offline scorecard PWA | Bonus | `frontend/` Service Worker + IndexedDB | Manifest + cached assets | Client IndexedDB | Last synced scoreboard/scorecard viewable offline | Manual Lighthouse / offline test (Phase 13) |
| **B3** | Voice Ask the Match | Bonus | `frontend/` Web Speech API | Reuses `POST /api/matches/:id/ask` | None | Mic input transcribes question into Ask the Match (graceful fallback if unsupported) | Manual Chrome/browser test (Phase 13) |

---

## 3. Ambiguous Requirements & Proposed Assumptions

| Ambiguity | Risk if Unresolved | Proposed Assumption (Documented Baseline) |
|---|---|---|
| **Over numbering (`0`-indexed vs `1`-indexed)** | Contract shows `{"innings":1,"over":2,"bucket":"6-10"}`; off-by-one breaks prediction lock & scoring | **1-indexed overs (`1`–`20`)**: Over `1` = deliveries bowled while `completedOvers == 0` (display `0.1`–`0.6`); Over `2` = `1.1`–`1.6`. Over `K` is locked as soon as the first delivery of Over `K` is persisted. |
| **Prediction window (upcoming over & Over 1)** | Contract sends `{"innings":1,"over":2,"bucket":"6-10"}` without `cycleId` | Fans may predict any upcoming unstarted over **while the current over is being played** (not only between overs). Over `1` of innings `2` is open throughout innings `1`; Over `1` of innings `1` is open until its first delivery commits. **Phase 6 reminder:** prediction requests crossing match-cycle boundaries require explicit server-side & UI handling without breaking the official request contract. |
| **Match format & teams** | Format & teams unspecified | **T20 (20 overs/innings, 10 wickets max), India vs Australia** for match `demo`. UI and API explicitly label match data as **Simulated** (not real international cricket scores). One cycle lasts ~8.5–9 minutes at 2.0s/ball. |
| **Pause between innings / match cycles** | Long breaks (>3s) could violate "at least one delivery every 3 seconds" | **Zero extended pause**: completion state is recorded on the final ball of the innings/match, and the next innings or next match cycle emits its first ball on the very next 2.0s tick. |
| **Leaderboard scope across looping cycles** | Resetting scores every ~9 min could wipe earned evaluator/fan points | Default `GET /api/matches/:id/leaderboard` aggregates **cumulative points across all cycles of match `:id`**, ensuring earned points survive cycle rollover. Optional `?scope=cycle` query parameter returns current-cycle-only standings. |
| **Incomplete over scoring** | Innings ends mid-over (all out or target chased) before 6 legal balls | Final partial over is **voided** (marked `voided` in `over_results`, 0 points awarded, no false `0-5` win for a 1-ball chase). Only completed overs (6 legal balls) are settled. |
| **WebSocket connect without `since`** | Sending tens of thousands of historical balls over WS risks OOM | When `since` is **omitted**, client subscribes to live events only (and fetches recent history via REST `GET /api/matches/:id/balls`). When `since` is **provided**, server replays all persisted balls with `seq > since` in ascending order (chunked safely). |
| **Chat moderation outage behavior** | OpenRouter timeout/5xx during chat submission | **Fail closed** with HTTP `503 Service Unavailable` so unmoderated abusive messages never bypass M5. Never return `422` for provider outages. |
| **`POST /api/matches/:id/simulate` payload** | Contract specifies endpoint & admin restriction, not body shape | Empty body `{}` or `{"action":"step"}` immediately generates one persisted delivery using the same engine as the simulator loop. Optional `{"action":"pause"}` / `{"action":"resume"}` for admin debugging without changing the default contract. |
| **Commentary prompt scope** | "Commentary must use only the relevant ball data" | Prompt supplies **strictly** the single delivery's structured data (ball number, batter, bowler, outcome, runs, extras, wicket, resulting innings score) — no future balls, no unverified history. |
| **Validation library** | Master stack lists TS/Express without naming a validator | **Approved:** reusable, **zero-dependency runtime TypeScript validators** (no Zod initially). TypeScript compile-time types alone are never relied upon for runtime input validation. |
| **Frontend routing** | Master stack lists React + Vite without naming a router | **Approved:** `react-router-dom` is included in the approved frontend technology stack. |
| **Ask the Match auth** | Official spec does not mandate auth for `/ask` | **Approved:** public access protected by IP rate limiting, question-length validation, concurrent-request caps, and AI usage controls. |

---

## 4. Mandatory Feasibility Check

Every mandatory requirement (M1–M7) is **fully satisfiable** using the approved technology stack without introducing any unapproved framework or service.

- **One notable operational caveat (M6.1 cost/quota):** Running an always-on simulator at 2.0s/ball produces **~43,200 deliveries/day**. Free-tier OpenRouter API quotas typically cannot sustain that volume 24/7. See [`ai-design.md`](./ai-design.md) for micro-batching, workload math, low-cost model criteria, and spending safeguards.
