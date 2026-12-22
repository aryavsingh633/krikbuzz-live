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
- **`POST /api/matches/:id/chat`**
- **Auth:** Bearer token required (`FAN` or `ADMIN`).
- **Request:**
  ```json
  { "text": "What a cover drive!" }
  ```
- **Validation:** `text` trimmed string, 1–500 chars; reject empty/whitespace-only or null bytes.
- **Execution Order:**
  1. Authenticate & validate input (`401` / `400`).
  2. Check rolling rate limit: **max 5 messages / 10s per fan** (`429` before calling AI!).
  3. Call OpenRouter AI moderation (`422` if abusive; `503` if moderation service fails).
  4. Insert into `chat_messages` (`APPROVED`).
  5. Broadcast WS `chat` event.
- **Response (`201`):**
  ```json
  {
    "message": {
      "id": "<uuid>",
      "matchId": "demo",
      "user": { "id": "<uuid>", "name": "Riya" },
      "text": "What a cover drive!",
      "createdAt": "..."
    }
  }
  ```
- **Errors:** `400`, `401`, `404`, `422` abusive content, `429` rate limit exceeded, `503` moderation unavailable.

### 1.9 Ask the Match
- **`POST /api/matches/:id/ask`**
- **Auth:** **Public access** (approved) protected by IP-based rate limiting (`10 req/min/IP`), **concurrent-request caps** (e.g., max `2` in-flight requests per IP and max `10` globally), question-length validation, and AI usage controls.
- **Request:**
  ```json
  { "question": "Who is the top scorer in this innings?" }
  ```
- **Validation:** `question` trimmed string, 3–300 chars.
- **Response (`200`):**
  ```json
  {
    "answer": "In the current innings (Innings 1, Cycle 1), V. Kohli is the top scorer with 42 runs off 26 balls.",
    "grounded": true,
    "intent": "TOP_SCORER"
  }
  ```
  *`grounded` and `intent` are non-breaking helpful metadata; `answer` is always present.*
  If unsupported or unverifiable, returns `200` with a clear refusal in `answer` and `"grounded": false`.
- **Errors:** `400` invalid question, `404` match not found, `429` rate limit, `503` AI unavailable (only if intent classifier fails).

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
| `GET` | `/api/auth/me` | Bearer | Restore current user session on frontend reload |
| `GET` | `/api/matches/:id` | Public | Full match snapshot: teams, current cycle, both innings summaries, batting/bowling scorecards, current over chips |
| `GET` | `/api/matches/:id/chat?limit=50` | Public | Load recent approved chat messages on initial page open |
| `GET` | `/api/matches/:id/predictions/me` | Bearer | Show the signed-in fan's pending & settled predictions for the current cycle |
| `GET` | `/api/health/ready` | Public | Readiness check verifying PostgreSQL connectivity (for Docker/ops) |
| `GET` | `/api/matches/:id/summary` | Public | *(Phase 12 — G2)* Latest completed innings's 3 grounded AI highlights |
