# Krikbuzz Live — API Contracts

> **Preservation Rule:** All official evaluator contracts below keep their exact HTTP methods, paths, request fields, and core response keys. Additional fields are strictly additive only when non-breaking.

## Conventions
- **Base URL:** `/api` (proxied behind the same origin as frontend and `/ws`).
- **Auth header:** `Authorization: Bearer <jwt>`.
- **Content-Type:** `application/json`.
- **Standard error shape:** `{"error": "<human-readable message>", "code": "<MACHINE_CODE>"}`.
- **Common status codes:** `400` validation error, `401` missing/invalid token, `403` insufficient role, `404` resource not found, `409` duplicate/locked conflict, `422` moderation rejected, `429` rate limit exceeded, `500` unexpected error (no stack trace in prod), `503` AI moderation unavailable.

---

## 1. Official Evaluator Endpoints

### 1.1 Health Check
- **`GET /api/health`**
- **Auth:** Public.
- **Response (`200`):** `{"status":"ok"}`
- **Notes:** Preserved exactly as required. (Deep DB readiness check can be exposed separately at `GET /api/health/ready` if needed for deployment probes.)

### 1.2 Signup
- **`POST /api/auth/signup`**
- **Auth:** Public.
- **Request:**
  ```json
  { "email": "fan@example.com", "password": "StrongPassword123!", "name": "Riya" }
  ```
- **Validation:**
  - `email`: valid email, trimmed & lowercased, max 255 chars.
  - `password`: string, min 8 chars, max 128 chars.
  - `name`: non-empty string, trimmed, 1–100 chars.
  - **`role` field ignored/rejected:** public signup **always** assigns `role: "FAN"`.
- **Response (`201`):**
  ```json
  {
    "token": "<jwt>",
    "user": { "id": "<uuid>", "email": "fan@example.com", "name": "Riya", "role": "FAN" }
  }
  ```
- **DB Ops:** Check unique email → bcrypt hash → insert into `users`.
- **Errors:** `400` invalid input, `409` email already exists, `429` auth rate limit.

### 1.3 Login
- **`POST /api/auth/login`**
- **Auth:** Public.
- **Request:**
  ```json
  { "email": "fan@example.com", "password": "StrongPassword123!" }
  ```
- **Validation:** `email` and non-empty `password` required.
- **Response (`200`):**
  ```json
  {
    "token": "<jwt>",
    "user": { "id": "<uuid>", "email": "fan@example.com", "name": "Riya", "role": "FAN" }
  }
  ```
- **DB Ops:** Lookup user by lowercased email → `bcrypt.compare`.
- **Errors:** `400` invalid input, `401` invalid email or password (generic message to prevent account enumeration), `429` auth rate limit.

### 1.4 List Matches
- **`GET /api/matches`**
- **Auth:** Public.
- **Response (`200`):**
  ```json
  {
    "matches": [
      {
        "id": "demo",
        "title": "IND vs AUS — Simulated T20",
        "isSimulated": true,
        "status": "LIVE",
        "lastSeq": 142,
        "cycleNumber": 1,
        "maxOvers": 20,
        "teamA": { "code": "IND", "name": "India" },
        "teamB": { "code": "AUS", "name": "Australia" },
        "currentInnings": {
          "inningsNumber": 1,
          "battingTeam": "IND",
          "bowlingTeam": "AUS",
          "runs": 84,
          "wickets": 2,
          "overs": "9.4",
          "legalBalls": 58,
          "runRate": 8.69,
          "target": null,
          "requiredRunRate": null,
          "isFreeHit": false
        }
      }
    ]
  }
  ```
- **DB Ops:** Read `matches`, `teams`, active `match_cycles`, and active `innings`.

### 1.5 Ball History
- **`GET /api/matches/:id/balls?since=<seq>`**
- **Auth:** Public.
- **Query Params:**
  - `since` (optional, default `0`): non-negative integer (`0..Number.MAX_SAFE_INTEGER`). Returns every delivery where `seq > since` in **ascending `seq` order**.
- **Consistency & Streaming (Phase 4 audited):** captures `matches.last_seq` watermark first, then streams `{"balls":[...]}` directly in `1,000`-row flat SQL `JOIN` batches **without** holding a DB transaction open across slow HTTP writes (with `drain` backpressure and disconnect abort; safe because `last_seq` and immutable `ball_deliveries` commit atomically). Never silently truncates history.
- **Response (`200`):**
  ```json
  {
    "balls": [
      {
        "type": "ball",
        "seq": 143,
        "matchId": "demo",
        "cycleNumber": 1,
        "innings": 1,
        "over": 10,
        "ballInOver": 5,
        "deliveryIndexInOver": 5,
        "isLegal": true,
        "battingRuns": 4,
        "extraType": "NONE",
        "extraRuns": 0,
        "wideRuns": 0,
        "noBallRuns": 0,
        "byeRuns": 0,
        "legByeRuns": 0,
        "totalRuns": 4,
        "isBoundary": true,
        "completedRuns": 0,
        "isWicket": false,
        "wicketType": null,
        "batter": "V. Kohli",
        "nonStriker": "R. Sharma",
        "bowler": "M. Starc",
        "dismissedPlayer": null,
        "eventCode": "4",
        "description": "9.5 M. Starc to V. Kohli, FOUR",
        "commentary": null,
        "score": {
          "runs": 88,
          "wickets": 2,
          "overs": "9.5",
          "legalBalls": 59,
          "runRate": 8.95
        },
        "createdAt": "2026-12-22T12:00:02.120Z"
      }
    ]
  }
  ```
  *`commentary` is `null` until Phase 8 async AI worker completes and attaches it.*
- **DB Ops:** Indexed `SELECT` on `ball_deliveries` LEFT JOIN `ai_commentary` + `players`.
- **Errors:** `400` invalid `since` value, `404` unknown match ID.

### 1.6 Submit Prediction
- **`POST /api/matches/:id/predictions`**
- **Auth:** Bearer token required (`FAN` or `ADMIN`).
- **Request:**
  ```json
  { "innings": 1, "over": 2, "bucket": "6-10" }
  ```
- **Validation:**
  - `innings`: integer `1` or `2`.
  - `over`: integer `1`..`match.maxOvers` (**1-indexed**).
  - `bucket`: exact enum `"0-5" | "6-10" | "11+"`.
  - `expectedCycleNumber` *(optional, backward-compatible)*: positive integer preventing stale browser tabs from silently submitting into a newly rolled-over cycle (`409 STALE_MATCH_CYCLE`).
  - Rejects unknown/privileged fields (`userId`, `pointsAwarded`, `status`, `actualBucket`, etc.) with `400`.
- **Authorization / Rules (Phase 6 implemented):**
  - Resolved against the **currently active `match_cycle`** under `matches FOR UPDATE`.
  - Strictly the **next unstarted over** is eligible (current over before its first delivery; immediate next over once current over's first delivery — legal, wide, or no-ball — commits; distant future overs rejected with `409 OVER_NOT_ELIGIBLE`).
  - Rejected with `409` if over has already started (`OVER_LOCKED`), innings completed (`INNINGS_COMPLETED`), cycle completed (`CYCLE_COMPLETED`), stale cycle (`STALE_MATCH_CYCLE`), or duplicate prediction (`DUPLICATE_PREDICTION`).
  - Rate-limited separately per user: **`30 req / 60s`** for `POST` submissions and **`120 req / 60s`** for `GET /predictions/me` reads (so UI polling never exhausts submission quota). Both `FAN` and `ADMIN` roles may submit predictions; `POST /simulate` remains strictly `ADMIN`-only.
  - **Terminal unplayed-over cleanup:** if an innings or cycle ends early, any `PENDING` predictions for unplayed overs in that terminated innings/cycle are atomically marked `VOIDED` (`0` points, excluded from settled counts, no fabricated `over_results` rows). Valid Innings 2 predictions are preserved when only Innings 1 ends.
- **Response (`201`):**
  ```json
  {
    "prediction": {
      "id": "<uuid>",
      "matchId": "demo",
      "cycleNumber": 1,
      "innings": 1,
      "over": 2,
      "bucket": "6-10",
      "status": "PENDING",
      "pointsAwarded": null,
      "createdAt": "..."
    }
  }
  ```
- **DB Ops:** Transactional check + insert (see [`database-design.md`](./database-design.md) §5).
- **Errors:** `400` invalid input, `401` unauthenticated, `404` match not found, `409` over locked or duplicate prediction.

### 1.7 Leaderboard
- **`GET /api/matches/:id/leaderboard`**
- **Auth:** Public.
- **Query Params:** optional `scope=all|cycle` (default `all` so points persist across looping demo cycles), `limit` (`1..100`, default `50`), `offset` (`0..10000`, default `0`).
- **Ranking:** standard competition ranking (`RANK() OVER (ORDER BY points DESC)`, e.g. `1, 1, 3`) computed **before** pagination inside a **single atomic CTE snapshot** (preventing torn cross-cycle reads), with deterministic final tie-breaker `exactHits DESC, settledPredictions ASC, name ASC, userId ASC`. Never exposes emails, password hashes, or tokens. Note: live settlement may shift ranks across separate paginated requests.
- **Response (`200`):**
  ```json
  {
    "matchId": "demo",
    "scope": "all",
    "cycleNumber": 1,
    "total": 1,
    "leaderboard": [
      {
        "rank": 1,
        "userId": "<uuid>",
        "name": "Riya",
        "points": 23,
        "exactHits": 2,
        "adjacentHits": 1,
        "settledPredictions": 4
      }
    ]
  }
  ```
- **Errors:** `404` match not found.

### 1.8 Post Fan Chat Message
- **`POST /api/matches/:id/chat`** *(Phase 7 implemented)*
- **Auth:** Bearer token required (`FAN` or `ADMIN`). Author identity (`id`, `name`) is loaded strictly from PostgreSQL.
- **Request:**
  ```json
  { "text": "What a cover drive!" }
  ```
- **Validation:** Plain JSON object containing only `text` (rejects unexpected/privileged fields like `userId`, `role`, `authorName`, `moderationStatus` with `400`). Trimmed string, **1–500 Unicode code points** (matching PostgreSQL `VARCHAR(500)`). Rejects empty/whitespace-only and ASCII/line-separator control characters while preserving Hindi Devanagari, Hinglish, English, and emojis.
- **Execution Order:**
  1. Authenticate & authorize (`401` / `403`).
  2. Validate match ID and JSON body (`400`).
  3. Synchronous rolling-window rate limit: **max 5 submission attempts / 10s per authenticated user** (`429` with `Retry-After` *before* any async DB/AI call; rejected `422` and unavailable `503` attempts count against the allowance). Single-instance only; distributed Redis enforcement belongs to Phase 12.
  4. Verify match exists (`404` before calling OpenRouter).
  5. OpenRouter AI moderation **outside any DB transaction or lock** (`422` if abusive; `503` fail-closed if unconfigured, timed out, rate-limited, malformed, or busy).
  6. Persist approved message in `chat_messages` (`moderation_status = 'APPROVED'`).
  7. Broadcast non-ball WS `chat` event post-commit (isolated non-blocking hook + independent chat reconciliation recovery).
- **Response (`201`):**
  ```json
  {
    "message": {
      "id": "<uuid>",
      "matchId": "demo",
      "authorName": "Riya",
      "text": "What a cover drive!",
      "createdAt": "2026-12-22T19:00:00.000Z"
    }
  }
  ```
- **Errors:** `400` invalid input, `401` missing/invalid auth, `403` unauthorized role, `404` match not found, `422` abusive content (`CHAT_MODERATION_REJECTED`), `429` rate limit exceeded (`CHAT_RATE_LIMITED` + `Retry-After`), `503` moderation unavailable (`MODERATION_UNAVAILABLE`).

#### Additional Public Read Endpoint: `GET /api/matches/:id/chat`
- **Auth:** Public (independent IP rate limit: `120 req / 60s`).
- **Query Params:** `limit` (`1..100`, default `50`), optional opaque keyset cursor `before` (load older messages) **or** `after` (reconnect catch-up) — mutually exclusive. Cursors encode microsecond-precision PostgreSQL `(created_at, id)` tuples so concurrent same-millisecond inserts never skip or duplicate.
- **Response (`200`):** `{ matchId, messages: ChatMessageDto[], hasMore, nextBeforeCursor, nextAfterCursor, latestCursor }` in chronological order (`oldest -> newest`). Returns only `APPROVED` messages and safe public fields. Chat history spans match cycles on the permanent `demo` match.

### 1.9 Ask the Match
- **`POST /api/matches/:id/ask`** *(Phase 8 implemented)*
- **Auth:** **Public access** protected by IP-based rolling rate limit (`AI_ASK_RATE_LIMIT_PER_IP_PER_MINUTE`, default `10 req/min/IP`), concurrent-request caps (`max 2/IP`, `max 2` Groq / `10` OpenRouter global), and the shared `AiBudgetManager` (`ask` interactive priority).
- **Request:**
  ```json
  { "question": "Who is the top scorer in this innings?" }
  ```
- **Validation:** Plain JSON object containing only `question` (rejects unexpected fields with `400`). Trimmed string, `3–300` Unicode code points, no control chars. Obvious prompt-injection/SQL/secret-exfiltration attempts return `200` refusal (`grounded: false`) locally with zero LLM calls.
- **Response (`200`):**
  ```json
  {
    "answer": "V. Kohli is the top scorer with 42 runs off 26 balls (4 fours, 2 sixes, SR 161.5). (Cycle #1, Innings 1, 7.2 ov, Seq #44)",
    "grounded": true,
    "intent": "TOP_SCORERS",
    "snapshot": { "matchId": "demo", "cycleNumber": 1, "innings": 1, "lastSeq": 44, "overs": "7.2", "score": "68/2" }
  }
  ```
  *Preserves the required `{"answer":"..."}` contract.* Unsupported/unknown questions return `200` with `"grounded": false` and explicit refusal.
- **Errors:** `400` invalid question, `404` match not found, `429` rate/concurrency limit, `503` AI unavailable.

#### Additional Public Read Endpoint: `GET /api/matches/:id/commentary`
- **Query Params:** `afterSeq` (non-negative integer, default `0`), `limit` (`1..200`, default `60`).
- **Response (`200`):** `{ matchId, commentaries: [{ ballSeq, text, model, createdAt }] }` ascending by `ballSeq`. Supports bounded commentary catch-up after WebSocket reconnect.

### 1.10 Trigger Simulation (Admin Only)
- **`POST /api/matches/:id/simulate`**
- **Auth:** Bearer token required.
- **Authorization:** **`role === "ADMIN"`** (`401` if unauthenticated, `403` if `FAN`).
- **Request (optional, Phase 4):** empty body or `{"action":"step"}` (default). `pause`/`resume` are reserved for future admin controls if needed.
- **Response (`200`):**
  ```json
  {
    "action": "step",
    "matchId": "demo",
    "simEnabled": true,
    "ball": { "type": "ball", "seq": 144, "..." : "..." }
  }
  ```
- **Errors:** `400` invalid action, `401`, `403`, `404`.

### 1.11 WebSocket Endpoint
- **`GET /ws?matchId=<id>&since=<seq>`** (HTTP `101 Switching Protocols` Upgrade, native `ws`, `perMessageDeflate: false`, `maxPayload: 16KB`)
- **Validation & error codes (rejected before upgrade):** `400` malformed URL, missing/invalid `matchId`, duplicate/unexpected query params, or invalid/unsafe `since`; `403` disallowed browser `Origin` (missing `Origin` allowed for native evaluator clients; exact same-origin `Host` allowed); `404` wrong path or unknown match; `429` concurrent upgrade limit; `503` connection limit or shutting down.
- **Modes:** `since` omitted → live-only (`connected` with `replayFrom: null`); `since=<int>` → ordered replay of `(since, last_seq]` in 500-row batches + race-free handoff to live. If `since > last_seq`, server clamps cursor back to `last_seq` so future deliveries are never skipped.
- **Read-only feed:** unexpected inbound client messages close the socket (`1003`); oversized frames close with `1009`.
- Full event schemas and replay mechanics documented in [`realtime-design.md`](./realtime-design.md).

---

## 2. Minimal Supporting Frontend Endpoints

| Method | Path | Auth | Purpose |
|---|---|---|---|
| `GET` | `/api/auth/me` | Bearer | Restore/refresh current user profile |
| `GET` | `/api/matches/:id/scorecard` | Public | *(Phase 9)* Read-only active-cycle batting, bowling, extras breakdown, and fall-of-wickets scorecard computed inside one `RepeatableRead` snapshot using canonical `scoring/` helpers. (`GET /api/matches` also includes additive `simEnabled`, `resultSummary`, `remainingLegalBalls`, and `runsRequired` fields.) |
| `GET` | `/api/matches/:id/analytics[?cycle=N]` | Public | *(Phase UI-4)* Read-only authoritative cycle analytics (`runsProgression`, `overs`, `runRateProgression`, `partnerships`, `phases`, `boundaries`, `wickets`, `momentum`, `didNotBat`, `bowlerExtras`, `availableCycles`, `lastIncludedSeq`, `snapshotAt`) computed inside one `RepeatableRead` snapshot without locking the `matches` row. Optional `cycle` must be an integer `1..1000000` (`400` invalid, `404` unknown match or cycle). Never cached by the service worker and never fabricates win probabilities. |
| `GET` | `/api/matches/:id/chat?limit=50` | Public | Load recent approved chat messages on initial page open |
| `GET` | `/api/matches/:id/predictions/me` | Bearer | Show the signed-in fan's pending & settled predictions for the current cycle |
| `GET` | `/api/health/ready` | Public | Readiness check verifying PostgreSQL connectivity (for Docker/ops) |
| `GET` | `/api/matches/:id/innings-summaries[?cycle=N]` | Public | *(Phase 12.2 — G2)* Read-only persisted AI innings summaries (3 validated highlights + grounded stats snapshot) and job status (`PENDING \| PROCESSING \| COMPLETED \| FAILED \| UNAVAILABLE`) for the active cycle or explicit historical cycle `N`. Rejects invalid `cycle` with `400`, missing match/cycle with `404`. Never exposes prompts, credentials, or raw provider responses. |
| `GET` | `/api/push/config` | Public | *(Phase 13.1 — B1)* Returns `{ enabled, vapidPublicKey }` (never exposes `VAPID_PRIVATE_KEY`). |
| `GET` | `/api/push/subscriptions` | Bearer | *(Phase 13.1 — B1)* Safe multi-device subscription metadata (`endpointOrigin`, `status`, `preferences`, `lastSuccessAt` — never raw secrets). |
| `POST` | `/api/push/subscriptions` | Bearer | *(Phase 13.1 — B1)* Registers/updates an owned SSRF-validated HTTPS browser push subscription (max 10/user; `409 ENDPOINT_ALREADY_OWNED` blocks cross-account hijacking). |
| `DELETE` | `/api/push/subscriptions/:id` | Bearer | *(Phase 13.1 — B1)* Deletes an owned subscription (`404` otherwise). |
| `PATCH` | `/api/push/subscriptions/:id/preferences` | Bearer | *(Phase 13.1 — B1)* Toggles match-specific wicket alert preference `{ matchId, enabled }` on an owned subscription. |
