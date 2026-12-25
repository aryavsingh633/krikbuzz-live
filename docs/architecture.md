# Krikbuzz Live — System Architecture

> **Architecture Style:** Modular Monolith (`frontend/` + `backend/`) with PostgreSQL as the single source of truth, a single-origin reverse proxy (Nginx) in production, and zero unnecessary microservices.

---

## 1. High-Level System Architecture

```mermaid
flowchart LR
    subgraph Clients["Clients (Browser / Evaluator)"]
        UI["React + Vite SPA\n(Mobile-First)"]
        WSClient["WS Clients\n(50+ concurrent)"]
    end

    Nginx["Nginx Reverse Proxy\n(Single Public Origin HTTPS/WSS)"]

    subgraph Backend["Node.js + Express + TS (Modular Monolith)"]
        API["REST API\n(Auth, Matches, Predict,\nLeaderboard, Chat, Ask)"]
        WSHub["Native WebSocket Hub\n(ws, /ws?matchId&since)"]
        Sim["Always-Live Simulator\n(2.0s tick + DB lease)"]
        Scoring["Pure TS Cricket\nScoring Engine"]
        AIWorker["Async AI Worker\n(FOR UPDATE SKIP LOCKED)"]
        AIService["AI Service\n(Commentary, Ask, Mod)"]
    end

    DB[("PostgreSQL\n(Prisma ORM)\nSource of Truth")]
    OR["OpenRouter AI API\n(native fetch)"]

    UI -->|"HTTPS REST"| Nginx
    WSClient -->|"WSS /ws"| Nginx
    Nginx -->|"Static build"| UI
    Nginx -->|"/api/*"| API
    Nginx -->|"/ws"| WSHub

    API --> DB
    API --> AIService
    API --> WSHub

    Sim --> Scoring
    Sim -->|"1. Persist tx (last_seq++)"| DB
    Sim -->|"2. Enqueue ai_jobs (in tx)"| DB
    Sim -->|"3. Broadcast after commit"| WSHub

    WSHub -->|"Replay since=seq"| DB

    AIWorker -->|"Claim pending jobs"| DB
    AIWorker --> AIService
    AIService -->|"HTTPS JSON"| OR
    AIWorker -->|"Persist commentary"| DB
    AIWorker -->|"Broadcast commentary"| WSHub
```

---

## 2. Core Data Flow (Delivery → Broadcast → AI Commentary)

```mermaid
sequenceDiagram
    participant Sim as Simulator Tick
    participant Eng as Scoring Engine
    participant DB as PostgreSQL (Tx)
    participant Hub as WebSocket Hub
    participant Fans as Connected Clients (50+)
    participant Worker as Async AI Worker
    participant OR as OpenRouter API

    Sim->>DB: Check lease / fencing epoch
    Sim->>Eng: applyDelivery(matchState, event)
    Eng-->>Sim: nextState + ballRecord + overCompleted?
    Sim->>DB: BEGIN
    Note over Sim,DB: Lock match row (last_seq += 1)<br/>Insert ball_delivery (UNIQUE match_id, seq)<br/>Update innings & player stats<br/>If over completed: insert over_result & settle predictions<br/>If innings/match ended: roll to next innings/cycle<br/>Insert ai_jobs row (COMMENTARY, dedupe_key)
    DB-->>Sim: COMMIT
    Sim->>Hub: publishBall(event) + prediction/leaderboard updates
    Hub-->>Fans: {"type":"ball","seq":...} (<1000ms)
    Note over Worker,OR: Runs completely asynchronously (never blocks live feed)
    Worker->>DB: Claim ai_jobs row (FOR UPDATE SKIP LOCKED)
    Worker->>OR: Prompt with ONLY that ball's data
    OR-->>Worker: Structured JSON commentary line
    Worker->>DB: Save ai_commentary + mark job DONE
    Worker->>Hub: publishCommentary(seq, text)
    Hub-->>Fans: {"type":"commentary","seq":...}
```

---

## 3. Repository Structure

```text
krikbuzz-live/
├── README.md                        # Setup, architecture overview, run & test guide
├── docker-compose.yml               # Local/production orchestration (db, backend, nginx)
├── docker-compose.dev.yml           # Optional local Postgres-only compose override
├── .env.example                     # Root env template (for Docker Compose)
├── docs/                            # Phase 0 planning & living architecture docs
│   ├── requirements.md
│   ├── architecture.md
│   ├── database-design.md
│   ├── cricket-rules.md
│   ├── api-contract.md
│   ├── realtime-design.md
│   ├── ai-design.md
│   ├── security.md
│   ├── testing-strategy.md
│   ├── deployment.md
│   ├── roadmap.md
│   └── decisions.md
├── nginx/
│   └── nginx.conf                   # Single-origin routing (/, /api/, /ws) + HTTPS
├── backend/
│   ├── Dockerfile
│   ├── package.json
│   ├── tsconfig.json
│   ├── vitest.config.ts
│   ├── .env.example
│   ├── prisma/
│   │   ├── schema.prisma
│   │   ├── migrations/              # Created starting Phase 2
│   │   └── seed.ts                  # Idempotent demo teams, players, match 'demo', admin seed
│   └── src/
│       ├── index.ts                 # Bootstrap HTTP server, WS hub, simulator, AI worker, graceful shutdown
│       ├── app.ts                   # Express app factory (testable without listening)
│       ├── config/
│       │   └── env.ts               # Fail-fast typed env loader
│       ├── utils/
│       │   └── validators.ts        # Reusable zero-dependency runtime TS validators (no Zod)
│       ├── db/
│       │   └── prisma.ts            # Shared Prisma client lifecycle
│       ├── middleware/
│       │   ├── auth.ts              # JWT Bearer verification & requireRole('ADMIN')
│       │   ├── errorHandler.ts      # Centralized safe error mapping
│       │   ├── rateLimiter.ts       # In-memory rolling window limiter (5/10s chat, auth limit)
│       │   └── requestLogger.ts     # Structured request logging (no secrets/PII)
│       ├── modules/
│       │   ├── auth/                # Signup, login, bcrypt, JWT issue/verify
│       │   ├── scoring/             # PURE TS cricket engine (zero HTTP/WS/DB imports)
│       │   ├── matches/             # Match list, snapshot, scorecard, ball history
│       │   ├── simulator/           # Always-live tick loop, DB lease, delivery generator, cycle rollover
│       │   ├── realtime/            # Native ws hub, replay buffer, heartbeats, PubSub interface (G1 ready)
│       │   ├── predictions/         # Submission, locking tx, idempotent settlement, leaderboard query
│       │   ├── chat/                # Rate-limited chat persistence, moderation call, broadcast
│       │   └── ai/                  # OpenRouter client, commentary worker, Ask the Match pipeline, prompts
│       └── __tests__/               # Unit, integration, concurrency, WS replay & load tests
└── frontend/
    ├── Dockerfile
    ├── package.json
    ├── tsconfig.json
    ├── index.html
    ├── vite.config.ts
    ├── .env.example
    └── src/
        ├── main.tsx
        ├── App.tsx                  # Mobile-first shell & route/tab layout
        ├── index.css                # Tailwind CSS directives + design tokens
        ├── types/                   # Shared API/WS DTO TypeScript types
        ├── api/
        │   └── client.ts            # Typed native fetch wrapper (Bearer token, error parsing)
        ├── context/
        │   ├── AuthContext.tsx      # JWT persistence, user role, login/logout
        │   └── MatchContext.tsx     # Active match snapshot, live balls, commentary, leaderboard
        ├── hooks/
        │   ├── useMatchSocket.ts    # Reconnecting WS hook with since=seq & dedupe
        │   └── useDebouncedValue.ts
        ├── components/
        │   ├── layout/              # Header, connection status pill, mobile bottom nav
        │   ├── scoreboard/          # Live score banner, CRR/RRR, target, current-over balls
        │   ├── feed/                # Ball-by-ball feed + async AI commentary badge
        │   ├── scorecard/           # Batting & bowling tables
        │   ├── predictions/         # Over bucket selector (0-5, 6-10, 11+) & status badges
        │   ├── leaderboard/         # Live standings table
        │   ├── chat/                # Realtime chat stream + input + 422/429 feedback
        │   ├── ask/                 # Ask the Match panel + grounded answer display
        │   ├── admin/               # Admin-only match step/simulator status controls
        │   └── common/              # Loading skeleton, EmptyState, ErrorBanner, Modal
        └── pages/
            ├── HomePage.tsx         # Match directory + entry to 'demo'
            ├── MatchPage.tsx        # Primary live match centre
            ├── LoginPage.tsx
            └── SignupPage.tsx
```

---

## 4. Module Responsibility Boundaries

| Module | Allowed Imports | Forbidden |
|---|---|---|
| `scoring/` | Pure TypeScript types/utilities only | Express, `ws`, Prisma, `fetch`, `process.env`, timers |
| `matches/`, `auth/`, `predictions/`, `chat/` | `prisma`, `scoring`, `realtime` (interface), `ai` (interface) | Raw `ws` socket objects |
| `simulator/` | `prisma`, `scoring`, `realtime` (interface), `ai` (enqueue only — never calls OpenRouter!) | Direct OpenRouter HTTP calls |
| `realtime/` (`modules/websocket/`) | `ws`, `matches` (read-only SQL helpers) | Calling `scoring` or mutating match state |

> **Phase 5 WebSocket module (`backend/src/modules/websocket/`):** Shares the Express `http.Server` on `/ws?matchId=<id>&since=<seq>` (`noServer: true`, `perMessageDeflate: false`, `maxPayload: 16KB`). Combines `MatchPublicationCoordinator` (`O(1)` coalesced queue + 1s PostgreSQL reconciliation), `ReplaySemaphore` (bounded concurrent DB replays & waiter pruning), `WebSocketHub` (rooms, `30s` ping/pong heartbeats, `1 MiB` slow-client isolation, empty unattached coordinator pruning), and `websocket.server.ts` (strict upgrade validation + `5s` DB timeout).
| `ai/` | `prisma`, `scoring` (types), native `fetch` | Executing arbitrary LLM-generated SQL |

> **Why this matters:** Separating pure cricket logic (`scoring/`) from I/O lets Vitest verify every edge case in milliseconds, and keeping the simulator decoupled from OpenRouter guarantees an AI outage can **never** stall the 2-second live feed.

---

## 5. Always-Live Simulator Design

### Goals & Measurable Acceptance Criteria
- Configurable target interval: **2,000 ms** (`SIMULATOR_INTERVAL_MS=2000`, clamped to `≤ 2,500 ms` so normal timer jitter + short DB commit time remain within the **≤ 3,000 ms normal-operation requirement**).
- *Important reminder for Phase 4:* The official **maximum 3-second delivery interval** requirement must **not** be replaced by a 99% monitoring target. The rolling interval monitor supplements (and never relaxes) the official requirement; target interval remains configurable at `2,000 ms` with strict alerting on any gap `> 3,000 ms`.
- Runs continuously from server boot, even with **0 connected clients**.
- Explicitly labels generated `demo` match data (**T20, India vs Australia**) as **simulated** (`is_simulated: true`) — never presented as real international scores.
- Prevents duplicate simulator execution and recovers cleanly after restarts.

### Weighted Delivery Distribution
The delivery generator uses realistic T20 phase-aware weights (Powerplay 1–6, Middle 7–15, Death 16–20) with injectable seeded PRNG (so tests are deterministic!):
- Dot ball, 1, 2, 3, 4, 6 runs
- Wides & no-balls (with occasional extra runs)
- Wickets (bowled, caught, LBW, run-out, stumped) respecting active crease players
- Byes / leg-byes (low frequency) to exercise full extras logic

### Duplicate Prevention & Transactional Lease Validation
Because Redis is not introduced until G1, single-leader coordination uses PostgreSQL (`simulator_leases` — see [`database-design.md`](./database-design.md)):
1. Each backend process generates a unique `owner_id` (UUID) at startup.
2. Before each tick, it attempts to acquire/renew the lease row for `match_id = 'demo'` (`lease_until = NOW() + 10s`) when `lease_until < NOW()` (takeover increments `fencing_epoch`) OR `owner_id = $self`.
3. **Inside the same PostgreSQL transaction as `matches.last_seq += 1` and `ball_deliveries` insert:**
   - Lock `matches` row `FOR UPDATE`.
   - Re-verify `simulator_leases` row `WHERE match_id = 'demo' AND owner_id = $self AND fencing_epoch = $epoch AND lease_until > NOW()`.
   - If 0 rows match (stale owner whose lease expired during a GC pause/VM stall), **roll back immediately** — no delivery or sequence number is committed!

> **Teaching note — Fencing token:** Checking ownership *outside* the commit transaction creates a split-brain window. Re-checking `(owner_id, fencing_epoch, lease_until > NOW())` *inside* the delivery transaction makes stale commits impossible at the database level.

### Database Outage, Monitoring & Graceful Shutdown
- **Database outage behavior:** if PostgreSQL is unreachable, log a rate-limited error, **do not crash the Node process**, **do not emit fake in-memory balls**, and retry on an exponential backoff (`1s → 2s → 5s`, capped at `5s`). On recovery, re-acquire lease, rebuild state from PostgreSQL, and resume ticking (the WS hub's reconciliation loop broadcasts any previously committed-but-unbroadcast rows).
- **Delivery interval monitoring:** track `lastCommitAt`, rolling `maxGapMs`, and warn immediately whenever `actualGapMs > 3,000 ms` (exposable in internal health/log metrics).
- **Graceful shutdown (`SIGTERM` / `SIGINT`):** clear the tick timer first, await any in-flight `stepDelivery()` transaction (bounded timeout), release the `simulator_leases` row (`lease_until = NOW()`) so the replacement container can take over immediately without waiting 10s, then disconnect Prisma.

### Restart Recovery & Cycle Rollover
- On boot, the simulator reads `matches.last_seq`, the active `match_cycle`, and active `innings`, reconstructing `MatchState` directly from PostgreSQL (replaying the current innings's persisted deliveries through `scoring/`). Zero critical state lives solely in RAM.
- When an innings ends (all out, max overs, or target chased): same transaction marks innings `COMPLETED`, voids any partial over, enqueues optional G2 `INNINGS_SUMMARY`, and starts innings 2 or marks `match_cycle` `COMPLETED` with winner & margin.
- On the **very next 2.0s tick** (no extended pause), a new `match_cycle` (`cycle_number + 1`) begins while `matches.last_seq` continues strictly increasing (e.g., `249` → `250`).

### Admin Manual Step (`POST /api/matches/:id/simulate`)
- Uses the **exact same `stepDelivery()` transactional function** as the timer loop.
- Serializes on `SELECT ... FROM matches WHERE id = $1 FOR UPDATE`, so concurrent auto-tick + admin step always produce clean sequential `seq` numbers with zero collisions.

---

## 6. Frontend Architecture (Phase 9 Implemented)

### Component Hierarchy, Routing & State Strategy
- **Routing (`App.tsx`, `react-router-dom`):**
  - `/` (`HomePage`) — Krikbuzz Live intro, live match cards from `GET /api/matches` (simulated label, loading/empty/error states), and compact API health check.
  - `/matches/:id` (`LiveMatchPage`) — authoritative `ScoreboardHeader` + 6 accessible WAI-ARIA tabs (`Live`, `Scorecard`, `Predictions`, `Leaderboard`, `Fan Chat`, `Ask the Match`) with keyboard navigation (`ArrowLeft`, `ArrowRight`, `Home`, `End`) and mobile horizontal scrolling.
  - `/login` (`LoginPage`) and `/signup` (`SignupPage`) — accessible forms, email/password validation, password visibility toggle, duplicate-submit protection, and safe relative post-login redirect (`getSafeRedirectPath`).
  - `/profile` (`ProfilePage`, `RequireAuth`) — user identity/role, `demo` match prediction stats/rank, recent history, logout.
  - `/admin` (`AdminPage`, `RequireAdmin`) — match/cycle/score/`lastSeq`/`simEnabled` status and authorized manual step (`POST /api/matches/:id/simulate` with `{ action: 'step' }`). Client guards are UX only; backend RBAC enforces `ADMIN`.
  - `*` (`NotFoundPage`) — clean 404 fallback.
- **State management (no Redux):**
  - `AuthContext` stores the JWT **strictly in React memory** (refresh clears session) with abort/generation guards against stale auth responses.
  - `useMatchStream(matchId)` mounts **once** above the tabs on `LiveMatchPage` — manages snapshot load with exponential backoff, native `WebSocket` (`?matchId=<id>&since=<seq>`), strict `seq` deduplication, gap recovery, future-cursor resync, early/catch-up commentary map, and non-ball invalidation counters (`leaderboardVersion`, `predictionRefreshVersion`, `chatSyncVersion`, `commentarySyncVersion`).
- **Tab preservation & minimal requests:** Live/Predictions/Leaderboard/Chat/Ask remain mounted with CSS `hidden` so switching tabs preserves state, keeps the single WebSocket live, and triggers zero duplicate fetches. `ScorecardPanel` fetches `GET /api/matches/:id/scorecard` only when active (or on manual refresh / cycle rollover).
- **Reusable design system (`index.css`, `components/ui.tsx`, `components/Icons.tsx`, `components/AppShell.tsx`):** Dark stadium navy (`pitch-950/900/850/800`), emerald brand accent, red live indicators, accessible inline SVG icons, distinct `DeliveryChip` tokens (`W`=red, `6`=emerald, `4`=sky, extras=amber, runs=slate, dot=muted), and `prefers-reduced-motion` support.

### Mobile-First Responsive Layout
- **Mobile (`320px–767px`):** Sticky header with accessible hamburger drawer (`Escape` closes), stacked scoreboard, horizontally scrollable tabs, horizontally scrollable scorecard/leaderboard tables, non-disruptive ball-feed reading scroll.
- **Desktop (`1024px–1440px+`):** Multi-column `Live` view pairing the ball-by-ball feed with the **Recent Overs** summary & delivery legend rail, plus persistent header `ConnectionBadge`.

### Accessibility & UX States
- Skip-to-main-content link, semantic `<header>`, `<nav>`, `<main>`, `<footer>`, `<button>`, visible emerald focus rings (`.kb-focus`), `role="tablist" / "tab" / "tabpanel"` with roving `tabIndex`, `aria-live="polite"` used sparingly for connection/cycle/form feedback (never spamming every delivery), explicit loading/empty/error/retry states, and zero untrusted HTML rendering.

---

## 7. Phase 7 Fan Chat & AI Moderation Flow
- **Modules:** `backend/src/modules/ai/` (reusable OpenRouter `fetch` client, errors, config) and `backend/src/modules/chat/` (validation, rolling rate limit, fail-closed moderation, cursor-paginated persistence, routes).
- **Pipeline:** Authenticate → validate body (`1–500` Unicode code points, reject control chars & privileged keys) → reserve synchronous rolling-window slot (`5 / 10s` per user; single-instance until Phase 12 Redis) → verify match exists (`404`) → call OpenRouter moderation outside any DB transaction or lock (`422` rejected / `503` fail-closed) → insert `APPROVED` row in `chat_messages` → non-blocking post-commit WS `chat` broadcast (backed by independent 5s `reconcileChat()` sweep + frontend `?after=` catch-up).
- **Frontend safety:** `ChatPanel.tsx` renders plain React text (never `dangerouslySetInnerHTML`), preserves scroll position when loading older messages, counts Unicode code points, shows `Retry-After` countdown on `429`, and never auto-retries `POST` on network failures.
- Full keyboard navigation: semantic `<button>`, `<nav>`, `<form>`, visible focus rings, `tablist` / `tab` / `tabpanel` ARIA roles for mobile tabs and scorecard views.
- High-contrast color tokens for wicket (red), boundary 4 (blue), six 6 (emerald/amber), extra (slate) — never rely on color alone (include text badge `W`, `4`, `6`, `Wd`, `Nb`).

---

## 8. Offline PWA Scorecard Architecture (Phase 13.2 — B2)
- **Single origin-root service worker (`frontend/public/sw.js`):** Extends the existing B1 Web Push service worker without registering a second conflicting worker.
- **Native Web App Manifest & Icons:** `frontend/public/manifest.webmanifest` (`id: "/"`, `name: "Krikbuzz Live"`, `short_name: "Krikbuzz"`, `start_url: "/matches/demo"`, `scope: "/"`, `display: "standalone"`, `theme_color: "#070d18"`, `background_color: "#070d18"`) with real anti-aliased `192x192`, `512x512`, and maskable `512x512` PNG icons generated with zero external dependencies.
- **Build-time precache manifest (no Workbox / `vite-plugin-pwa`):** A lightweight Vite build plugin (`apply: 'build'`) in `frontend/vite.config.ts` emits `dist/precache-manifest.json` containing a SHA-256 content-derived version hash and exact hashed asset filenames. During local Vite dev/HMR, missing or non-JSON `/precache-manifest.json` cleanly skips precaching so HMR is never affected.
- **Cache separation & eviction:**
  - `krikbuzz-shell-<version>` — app shell, `index.html`, manifest, icons, and immutable hashed `/assets/*` bundles.
  - `krikbuzz-scorecards-v1` — validated public `GET /api/matches` and `GET /api/matches/:id/scorecard` responses with `X-Krikbuzz-Synced-At` and `X-Krikbuzz-Cache-Source` headers, bounded to 10 cached match scorecards (LRU/oldest eviction).
  - On `activate`, only obsolete `krikbuzz-shell-*` and superseded `krikbuzz-scorecards-*` caches are removed; compatible scorecards and unrelated caches stay intact.
- **Install & offline UX:** `InstallAppButton` surfaces `beforeinstallprompt` strictly on explicit user click (plus manual iOS Safari guidance) and hides in standalone mode. `useOnlineStatus` + `useMatchStream` + `ScorecardPanel` distinguish `network-offline`, `backend-unavailable`, `ws-disconnected`, `reconnecting`, and `online-live` states, disable network-dependent mutations cleanly with zero background queuing, and display explicit saved-snapshot timestamps without claiming cached data is live.

---

## 9. Voice-Based Ask the Match (Phase 13.3 — B3)
- **Zero-dependency browser-native architecture:** Uses `SpeechRecognition` / `webkitSpeechRecognition` via `useSpeechRecognition` + `SpeechRecognitionController` and `window.speechSynthesis` / `SpeechSynthesisUtterance` via `useSpeechSynthesis` + `SpeechSynthesisController`. No external STT/TTS APIs, Whisper, audio libraries, or new backend endpoints.
- **Single-session lifecycle:** `SpeechRecognitionController` enforces one active session at a time, monotonic `sessionId` fencing to discard late events after cancellation/unmount, index-based final-transcript deduplication, a bounded 30-second timeout, and zero auto-restart.
- **Explicit confirmation & Ask API reuse:** Completed transcripts populate the editable input in `AskMatchPanel.tsx` and never auto-submit. Confirmed text uses the exact existing `POST /api/matches/:id/ask` pipeline (same grounding, rate limits, and durable AI quota ledger).
- **Mutually exclusive echo protection:** Starting voice input cancels any active TTS playback, and starting answer playback cancels active recognition. Playback stops and recognition cancels automatically on unmount, Ask tab switch (`active === false`), match change, logout, or going offline.

---

## 10. AI Capacity Hardening (Post-B3 Optimization)
- **Atomic multi-instance commentary batching:** `claimReadyCommentaryBatchAtomic()` evaluates batch readiness (`batchSize` / `batchWaitMs` / expired leases) and claims atomically inside a short PostgreSQL advisory-locked transaction (`ai_comm_batch:<matchId>`), preventing dual-instance workers from splitting one ready batch into partial LLM calls.
- **Zero silent commentary loss:** `reconcileMissingCommentaryJobs()` runs on a bounded periodic schedule inside `AiCommentaryWorker`, recovering deliveries skipped under `maxPendingBacklog` strictly within the `eligibleSince` window without modifying the database schema or touching disabled-era history.
- **Strict interactive quota isolation:** Both `commentary` and `innings_summary` yield 100% of `interactiveReserved*` (`RPM`, `RPD`, `TPM`, `TPD`, `concurrent`) in `AiBudgetManager` and `DurableAiBudgetManager`, protecting Ask the Match and chat moderation even under heavy background load.
- **Safe historical recovery:** `backend/src/modules/commentary/ai-job.recovery.ts` + CLI `backend/src/scripts/recover-ai-jobs.ts` classify `quota`, `validation`, `expired`, and `permanent` failures without deleting data or overwriting canonical outputs.
