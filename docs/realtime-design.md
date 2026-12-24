# Krikbuzz Live — Realtime, Predictions & Fan Chat Design

> Covers Milestones 0.8 (Native WebSockets), 0.9 (Predictions & Leaderboard), and 0.10 (Fan Chat).

---

## 1. Native WebSocket Architecture (`ws`)

### Endpoint & Transport
- **URL:** `/ws?matchId=<id>&since=<seq>`
- Uses native Node `ws` library attached to the same `http.Server` as Express via `new WebSocketServer({ noServer: true })` and `server.on('upgrade', ...)`.
- Why `noServer: true`? Lets us validate path (`/ws`), `Origin` header, `matchId` existence, and integer `since` parameter **before** upgrading the TCP socket (rejecting bad upgrades cleanly with HTTP `400`/`403`/`404`).

> **Phase 5 implemented & audited (`backend/src/modules/websocket/`):** `WebSocketHub` attaches to `SimulatorService.onDeliveryCommitted()` for immediate low-latency push and pairs it with a per-match `MatchPublicationCoordinator` (`O(1)` coalesced `pendingTargetSeq` + 1s PostgreSQL reconciliation — note: 1s reconciliation is a *recovery* mechanism, not a hard 1s guarantee) so out-of-order async callbacks never overtake a missing delivery. `ReplaySemaphore` caps concurrent DB replays and prunes cancelled waiters, `perMessageDeflate` is disabled, inbound frames are rejected (`1003`/`1009`), and frontend `useMatchStream` pairs `GET /api/matches` snapshot `lastSeq` with `since=<lastSeq>` WS reconnect (plus future-cursor resync if `connected.latestSeq < lastAppliedSeq` and monotonic snapshot merging). *(Measured benchmark covers 50 concurrent native clients; higher fan-out estimates remain unmeasured planning guidance until Phase 10/12.)*
>
> **Phase 7 realtime chat (`chat` event):** Approved messages broadcast as `{ type: "chat", matchId, message: { id, authorName, text, createdAt } }` strictly post-commit via `broadcastChatMessage()` — **never** consuming ball sequence numbers or touching `MatchPublicationCoordinator` / `liveBuffer`. An independent 5s `reconcileChat()` sweep (using microsecond-exact PostgreSQL cursors and a bounded 1,000-ID dedupe set per room) recovers dropped post-commit broadcasts without touching the simulator. On reconnect (`connected`), frontend `ChatPanel` runs bounded `GET /api/matches/:id/chat?after=<latestCursor>` catch-up and merges/deduplicates by `id` alongside live frames.
>
> **Phase 12.1 (G1) Redis Pub/Sub Cross-Instance Scaling (`backend/src/modules/redis/`):**
> - **Why Redis:** Single-process in-memory fan-out reaches only clients connected to the committing backend. Redis Pub/Sub distributes committed event notifications (`ball` sequence hints, `leaderboard.updated`, `chat`, `commentary`) across all backend replicas using dedicated publisher & subscriber sockets on a namespaced channel (`${REDIS_KEY_PREFIX}:events`).
> - **PostgreSQL stays authoritative:** Redis Pub/Sub is ephemeral — `ball` envelopes carry **only** `{ version: 1, originId, matchId, seq, publishedAtMs }`. Each remote instance feeds that hint into its `MatchPublicationCoordinator`, fetches canonical `BallDto` rows from PostgreSQL, deduplicates repeats, and recovers out-of-order/missed hints automatically. Self-echo is dropped via per-process `originId`.
> - **Outage & failover behavior:** Simulator ownership remains on PostgreSQL `simulator_leases` + `fencing_epoch` (never replaced with a Redis lock). Project Redis uses **`maxmemory-policy=noeviction`** (active rate-limit keys are never silently evicted; all keys have bounded TTLs), publisher sockets set `disableOfflineQueue: true` with bounded command timeouts for fast failure, and subscriber registration tracks `subscribedChannels` to prevent duplicate listeners on reconnect. During a Redis interruption, `/api/health/ready` reports `503 degraded` (`redis: "unavailable"`), distributed Lua rate limiters fail closed (`503`, `REDIS_RATE_LIMIT_FAIL_OPEN=false`, rejected at startup if set `true` in production distributed mode), the simulator keeps committing balls, and PostgreSQL reconciliation recovers missed deliveries. Verified live: `7.9s` Redis outage → `503` readiness/fail-closed, `4` balls committed, `595 ms` recovery to `200 ready` with `0` duplicate broadcasts; `SIGTERM` leader failover completed in `854 ms` with `0` sequence gaps or duplicates.
> - **Distributed rate limiters:** Atomic Redis Lua sorted-set sliding windows enforce auth (`20/60s` IP, `10/60s` account using SHA-256 hashed normalized email — never raw email PII in Redis keys), chat (`5/10s` user, `120/60s` read IP), predictions (`30/60s` submit, `120/60s` read), Ask (`10/60s` IP), and admin `simulate` (`30/60s` user) identically across all replicas.
> - **Local two-instance procedure:**
>   1. `docker compose -f docker-compose.dev.yml up -d postgres redis`
>   2. Terminal A: `PORT=4000 REDIS_ENABLED=true REDIS_URL=redis://127.0.0.1:6379 npm run dev --workspace=backend`
>   3. Terminal B: `PORT=4001 REDIS_ENABLED=true REDIS_URL=redis://127.0.0.1:6379 npm run dev --workspace=backend`
>   4. Single-instance mode stays default (`REDIS_ENABLED=false`).
>
> **Phase 8 realtime commentary (`commentary` event):** Persisted AI commentary broadcasts as `{ type: "commentary", matchId, ballSeq, text, model, createdAt }` strictly post-commit via `broadcastCommentary()` — **never** consuming ball sequence numbers. An independent 5s `reconcileCommentary()` sweep uses a 10s `ai_commentary.created_at` overlap window + 1,000-seq dedupe set so even older balls whose commentary completed after newer balls are recovered without duplicates. Reconnecting frontend clients run bounded `GET /api/matches/:id/commentary?afterSeq=` catch-up; `useMatchStream` caches early commentary before its ball arrives and attaches it cleanly without triggering `GET /api/matches`.

### Event Schemas (JSON envelopes with `type`)

| Event `type` | Key Payload Fields | Notes |
|---|---|---|
| `connected` | `{ type: "connected", matchId, latestSeq, replayFrom }` | Sent first so client knows sync anchor |
| `ball` | `{ type: "ball", seq, matchId, cycleNumber, innings, over, ballInOver, isLegal, battingRuns, extraType, extraRuns, totalRuns, isWicket, wicketType, batter, nonStriker, bowler, eventCode, description, score, matchStatus?, resultSummary?, createdAt }` | **Required contract:** `type === "ball"` + strictly increasing integer `seq` |
| `commentary` | `{ type: "commentary", matchId, seq, text, model, createdAt }` | Sent asynchronously when AI job finishes |
| `innings.summary` | `{ type: "innings.summary", matchId, cycleNumber, inningsNumber, terminalSeq, summary }` | *(G2)* Non-ball event broadcast post-commit across Redis Pub/Sub & WS; never allocates ball `seq` or advances replay cursor; bounded 200-ID FIFO dedupe per room |
| `chat` | `{ type: "chat", matchId, id, user: { id, name }, text, createdAt }` | Sent only after moderation approval + DB commit |
| `leaderboard.updated` | `{ type: "leaderboard.updated", matchId, cycleNumber, innings, over, status: "COMPLETED", settledThroughSeq }` | Phase 6 non-ball invalidation pushed post-commit; never allocates ball `seq` or touches `lastAppliedSeq` |
| `prediction_state` | `{ type: "prediction_state", matchId, cycleNumber, innings, over, status: "locked"\|"settled"\|"voided", actualRuns?, actualBucket? }` | Broadcast when over's first ball locks predictions or over settles |
| `error` | `{ type: "error", code, message }` | Sent before closing invalid connection |

### Match Subscriptions & Ordered Replay
- Server maintains `rooms: Map<string, Set<ClientState>>` keyed by `matchId`.
- Each `ClientState` tracks:
  - `ws`: socket reference
  - `phase`: `'REPLAYING' | 'LIVE'`
  - `lastSentSeq`: highest `ball.seq` already written to this socket
  - `liveBuffer`: `BallEvent[]` (temporary buffer during replay, bounded at e.g. `500` events)
  - `nonBallBuffer`: `ServerEvent[]` (chat/commentary/leaderboard events queued while replaying so ball order completes first)
  - `isAlive`: heartbeat flag

### Race-Free Transition: Replay → Live

> **Teaching note — Why buffering matters:** Suppose a client reconnects with `since=100` while ball `103` is committed right during the DB query that returned `[101, 102]`. Without a buffer, the client might receive `103` first (from live pub/sub), then `101, 102` (from the DB query) — **out of order**!

Algorithm (executes safely on Node.js single-threaded event loop):
1. Parse & validate `matchId` and optional `since`.
   - If `since` is **omitted**: set `phase = 'LIVE'`, `lastSentSeq = currentMatchLastSeq`, send `connected`, done.
   - If `since` is **provided** (integer `≥ 0`): set `phase = 'REPLAYING'`, `lastSentSeq = since`, register client in `rooms.get(matchId)` **before** querying DB.
2. Any `publishBall(evt)` while `client.phase === 'REPLAYING'` pushes `evt` into `client.liveBuffer` instead of sending immediately.
3. Query PostgreSQL in ordered batches (`WHERE match_id = $1 AND seq > $cursor ORDER BY seq ASC LIMIT 500`) until a batch returns `< 500` rows.
   - Send each row if `row.seq > client.lastSentSeq`, updating `client.lastSentSeq = row.seq`.
   - Yield to the event loop between batches (`setImmediate`) so other live clients never stall.
4. Once the DB catch-up query completes, **synchronously** drain `client.liveBuffer` (no `await` inside this loop, so it is atomic in Node.js!):
   - Sort isn't needed if broadcast order matches commit order, though sorting by `seq` is cheap O(k log k) insurance.
   - Skip any event with `evt.seq <= client.lastSentSeq` (**deduplication**).
   - If `evt.seq === client.lastSentSeq + 1`: send and advance `client.lastSentSeq`.
   - If `evt.seq > client.lastSentSeq + 1`: a **gap** occurred (e.g., buffer overflowed or race between commit & broadcast) → re-run step 3 from `client.lastSentSeq`.
5. Flush `client.nonBallBuffer`, clear both buffers, and set `client.phase = 'LIVE'`.

### Heartbeats, Reconnection, Reconciliation & Failure Scenarios

#### PostgreSQL-Backed Publication Reconciliation (Prevents Permanently Missed Balls)
What if the delivery transaction commits ball `144` to PostgreSQL, and then an exception, GC stall, or network glitch happens before `publishBall(144)` runs?
- The `realtime` hub tracks `lastBroadcastSeq` per match (initialized to `matches.last_seq` on startup).
- After every simulator commit, the hub immediately calls `publishBall(evt)` advancing `lastBroadcastSeq`.
- A lightweight **reconciliation sweep** runs every `1,000 ms` (and immediately after any DB recovery/broadcast error):
  ```sql
  SELECT ... FROM ball_deliveries
  WHERE match_id = $1 AND seq > $lastBroadcastSeq
  ORDER BY seq ASC LIMIT 500;
  ```
- Any committed-but-unbroadcast rows are immediately published to `LIVE` clients (or buffered into `REPLAYING` clients) in strict ascending `seq` order, advancing `lastBroadcastSeq`.
- **Primary vs recovery path (Phase 5 reminder):** Immediate post-commit WebSocket broadcasting remains the **primary** delivery path; the `lastBroadcastSeq` PostgreSQL reconciliation sweep is strictly a **recovery mechanism** for missed broadcasts, never a replacement for immediate fan-out.

#### Failure Scenario Matrix

| Scenario | Server & Client Behavior |
|---|---|
| **Committed to DB, not broadcast** | Reconciliation sweep detects `ball_deliveries.seq > lastBroadcastSeq` within ~1s and broadcasts in ascending order. |
| **Single or multiple deliveries arrive during replay** | Client sits in `phase = 'REPLAYING'`; all live deliveries queue into bounded `liveBuffer` (max `500` events), then drain synchronously with `seq` deduplication before switching to `LIVE`. |
| **Client disconnects while replaying** | `ws.on('close')` sets `client.closed = true`; the batched DB replay loop checks `client.closed \|\| ws.readyState !== OPEN` before every batch and immediately aborts, freeing `liveBuffer`/`nonBallBuffer` to prevent leaks. |
| **Backend restarts** | Client reconnects with exponential backoff (`500ms → 1s → 2s → 4s → max 10s` + jitter) sending `?matchId=demo&since=<lastSeqRef.current>`, recovering every missed ball from PostgreSQL. |
| **Client too slow to consume events** | Hard `ws.bufferedAmount` cap (`1 MB`) closes stalled socket; `liveBuffer` overflow (`> 500` events) pauses/re-triggers DB replay from `lastSentSeq`. One slow mobile client never blocks healthy sockets or exhausts server RAM. |
| **Sequence gap detected** | Server: if `evt.seq > client.lastSentSeq + 1` during buffer drain, re-runs batched DB catch-up from `client.lastSentSeq`. Client: if incoming `ball.seq > lastSeqRef.current + 1`, immediately calls `GET /api/matches/:id/balls?since=<lastSeq>` (or reconnects WS with `since=<lastSeq>`). |
| **Client requests full history (`since=0`)** | Server streams in bounded `500`-row batches with `setImmediate` yields between batches (preventing event-loop starvation), checking `ws.bufferedAmount > 256 KB` for backpressure (waiting for socket drain or closing cleanly if stalled). Memory per replaying client stays bounded to 1 batch + `liveBuffer` (≤1 MB target). |

- **Server heartbeat:** every `25s`, send native WebSocket `ping`. Missing `pong` triggers `ws.terminate()` and room cleanup.
- **Client deduplication:** drop any incoming `ball` with `seq <= lastSeqRef.current`.

### 50-Client Fan-Out Latency Test Plan
- Spawn `50` (and optionally `100`) concurrent native `ws` clients connected to `/ws?matchId=demo`.
- Record server `broadcastStartTs` right after DB commit and client `receivedTs` upon message arrival (in same host/local benchmark, measure exact delta; over network measure relative delta from first-to-last client + end-to-end RTT).
- Run across ≥20 consecutive live deliveries (and optionally trigger a 20-client disconnect + replay burst mid-test).
- **Pass criteria:** 100% of clients receive 100% of deliveries, strictly ordered, zero duplicates, zero gaps, and **p100 (max) delivery latency < 1,000 ms** (expected local: < 50 ms).

### G1 Future Hook (Phase 12 — Not Implemented Yet)
- Define a tiny `RealtimePublisher` interface (`publish(matchId, event)`).
- Phases 1–11 use `InMemoryPublisher` (direct room broadcast).
- Phase 12 swaps in `RedisPubSubPublisher` without touching simulator, predictions, chat, or AI worker.

---

## 2. Predictions & Leaderboard Design

### Buckets & Scoring Matrix
Ordered buckets: `["0-5", "6-10", "11+"]`.

| Predicted \ Actual | `0-5` | `6-10` | `11+` |
|---|---|---|---|
| **`0-5`** | **10** (exact) | **3** (adjacent) | **0** |
| **`6-10`** | **3** (adjacent) | **10** (exact) | **3** (adjacent) |
| **`11+`** | **0** | **3** (adjacent) | **10** (exact) |

Formula: `idxDiff = Math.abs(bucketIndex(pred) - bucketIndex(actual))` → `0 => 10`, `1 => 3`, else `0`.

### Open / Lock Lifecycle, Usability & Cycle Transitions
- **Predict while the current over is live:** fans may submit predictions for **any upcoming unstarted over** *while the current over is actively being played* (never restricted to a brief pause between overs!). While Over `K` is live, the UI highlights **Over `K + 1`** as the primary prediction card.
- **First-over availability:** Over `1` of Innings `1` is open until its first delivery commits (brief on immediate cycle rollover); Over `1` of Innings `2` is open throughout all of Innings `1`.
- **Innings transitions:** when Innings `1` ends, remaining unstarted Innings `1` overs are rejected (`409`); Innings `2` overs (`1..20`) stay open until each over starts.
- **Locked on first delivery (including extras!):** the moment the simulator commits the **first delivery — including a wide or no-ball —** of `(innings, over)`, that over is locked. Server broadcasts `prediction_state: { status: "locked" }`.
- **Settled:** when the **6th legal ball** of that over commits, the simulator computes `overTotalRuns` (bat + all extras in that over), maps to `actualBucket`, inserts `over_results`, and scores all `PENDING` predictions for that `(cycle, innings, over)`.
- **Voided (incomplete over):** if an innings ends mid-over (all out or target chased), `over_results` inserts `status = 'VOIDED'` and pending predictions become `VOIDED` (`points_awarded = 0`).
- **Stale prediction requests crossing match-cycle boundaries (contract ambiguity):**
  - Because the official evaluator payload (`{"innings":1,"over":2,"bucket":"6-10"}`) carries **no `cycleId`**, a request clicked right at the end of Cycle `N` could arrive milliseconds after Cycle `N+1` starts.
  - **Server guarantee:** binds atomically to the active cycle under `matches FOR UPDATE` — never attaches to a closed cycle and never violates uniqueness.
  - **Frontend mitigation:** displays exact target badge (`Cycle #N · Innings I · Over O`), automatically refreshes/clears selected over whenever `cycleNumber` or `currentOver` advances over WS, disables submit during locked/transitioning states, and shows an informative message on `409 Conflict`.

### Preventing Race Conditions (Prediction vs Simulator)

> **Teaching note — The classic TOCTOU race:** If `POST /predictions` checked "has over 2 started?" in one query and inserted the prediction in a second query *without* locking, the simulator could sneak in the first ball of Over 2 between those two queries — accepting a prediction *after* the over started!

How we guarantee zero races:
1. Both `stepDelivery()` and `submitPrediction()` run inside a PostgreSQL transaction starting with **`SELECT ... FROM matches WHERE id = $1 FOR UPDATE`** (consistent lock order eliminates deadlocks; since deliveries happen only once every 2s and predictions are tiny <5ms inserts, lock contention is negligible).
2. Inside that lock:
   - `submitPrediction()` checks `current_cycle_id`, confirms no row exists in `ball_deliveries` for `(innings_id, over_number)`, and inserts the prediction.
   - `UNIQUE(user_id, match_cycle_id, innings_number, over_number)` guarantees two parallel requests from the same fan cannot both succeed (second receives `P2002` → HTTP `409 Conflict`).
3. **Idempotent settlement:** inside `stepDelivery()`, `over_results` has `UNIQUE(innings_id, over_number)`. Settlement only updates predictions where `status = 'PENDING'` and only proceeds if the `INSERT INTO over_results ... ON CONFLICT DO NOTHING RETURNING id` actually inserted a row. Re-running settlement can **never** double-award points.

### Leaderboard Updates
- After an over settles and commits, backend recomputes top leaderboard entries (`scope = 'all'`, cumulative across match cycles so points survive ~9-minute demo cycle rollovers) and broadcasts a WS `leaderboard` event.

---

## 3. Fan Chat & Abuse Moderation Design

### Flow
1. **Auth (`401`):** JWT Bearer required.
2. **Input validation (`400`):** trim text, reject empty or `> 500` chars, strip ASCII control characters (except safe whitespace).
3. **Rate limit (`429`):** per-`userId` **in-memory rolling window limiter** (5 timestamps allowed per 10,000 ms window).
   - Why rolling window instead of fixed 10s bucket? Fixed buckets allow a burst of 10 messages across a boundary (`t=9.9s` + `t=10.1s`). A rolling array of timestamps per user strictly enforces ≤5 messages in *any* 10s interval.
   - Checked **before** OpenRouter moderation so spam floods never burn AI tokens!
   - Periodic cleanup removes expired user keys to prevent memory leaks.
   - No Redis until G1 requires multi-instance consistency.
4. **AI Moderation (`422` / `503`):**
   - Calls OpenRouter with a dedicated fast moderation prompt, treating user text strictly inside delimited untrusted-input tags.
   - Demands strict JSON: `{"abusive": boolean, "category": "none"|"harassment"|"hate"|"profanity"|"threat"|"spam"|"other", "reason": string}`.
   - Validate JSON structure and types strictly.
   - If `abusive === true`: return **HTTP `422 Unprocessable Entity`** with a neutral reason; **do not** store or broadcast.
   - If OpenRouter times out (e.g., `5s`), returns 5xx, or returns malformed JSON: **fail closed** with **HTTP `503 Service Unavailable`** (never silently allow unmoderated abuse, never falsely return `422`).
5. **Persist & Broadcast (`201`):**
   - Insert into `chat_messages` (`moderation_status = 'APPROVED'`).
   - Broadcast WS `chat` event to all clients subscribed to `matchId`.
   - Frontend renders `text` strictly as plain JSX text (auto-escaped by React — **never** `dangerouslySetInnerHTML`) to prevent XSS.

---

## 4. Offline Fallback & Reconnection Semantics (Phase 13.2 — B2)
- **WebSocket stays offline when `navigator.onLine === false`:** On browser `offline`, `useMatchStream` closes the active socket cleanly, cancels pending timers, and reads the saved public `GET /api/matches` snapshot from the Service Worker cache (`X-Krikbuzz-Cache-Source: cache`) without attempting failing WebSocket reconnect loops.
- **Public-only network-first caching:** `GET /api/matches` and `GET /api/matches/:id/scorecard` use a bounded 4-second network timeout with automatic fallback to Cache Storage on network error or `502`/`503`/`504`. Stale responses cannot overwrite newer cached `(cycleNumber, lastSeq)` snapshots.
- **Reconnect recovery:** When the browser emits `online`, `useMatchStream` fetches a fresh network snapshot when viewing cached data (or resumes directly from `lastAppliedSeq`), opens a single WebSocket stream with `?since=<lastAppliedSeq>` to replay missed deliveries monotonically, and `ScorecardPanel` automatically refreshes its authoritative scorecard.
- **Honest UI status:** Cached snapshots are always labeled **Offline Mode / Saved Snapshot** with their `X-Krikbuzz-Synced-At` timestamp — never as live streaming data. No offline write queuing is performed for auth, predictions, chat, Ask the Match, push subscriptions, or admin simulate actions.
