# Krikbuzz Live

A mobile-first, real-time cricket match centre with live ball-by-ball updates, fan predictions, moderation-backed chat, and grounded AI commentary (India AI Open Round 2 — Full Stack Developer: Build).

> **Current Status:** Phase 8 complete (shared `AiBudgetManager` across moderation/commentary/Ask with interactive quota reservation & `429` cooldown, atomic `ai_jobs` commentary enqueue, fenced `FOR UPDATE SKIP LOCKED` batched `AiCommentaryWorker` with factual grounding validation, non-ball WS `commentary` broadcast + overlap recovery + `GET /api/matches/:id/commentary`, grounded public `POST /api/matches/:id/ask` using 13 allowlisted `REPEATABLE READ` statistics functions, inline AI commentary display, and `AskMatchPanel` on `/matches/demo`).
> Full responsive Phase 9 visual redesign and Phase 10–11 deployment remain pending.
> The permanent `demo` match (T20, India vs Australia) is explicitly marked `isSimulated: true` and uses fictional/simulated data, not real international cricket scores.

---

## Technology Stack

- **Frontend:** React 19, Vite, TypeScript (strict), Tailwind CSS v4, React Router DOM
- **Backend:** Node.js 22+, Express 5, TypeScript (strict), `ws` (`^8.23.4`), `bcrypt`, `jsonwebtoken`
- **Database:** PostgreSQL 16 (Docker Compose), Prisma ORM 7 (`@prisma/adapter-pg` + `pg`)
- **Testing:** Vitest, native `fetch`
- **Tooling:** npm workspaces (single lockfile), ESLint

---

## Prerequisites

- **Node.js** `>= 22.0.0` (tested on `v22.22.1`)
- **npm** `>= 9.0.0` (tested on `9.2.0`)
- **Docker** and **Docker Compose v2+** (for local PostgreSQL)

---

## Local Setup

### 1. Install dependencies
```bash
npm install
```

### 2. Configure local environment variables
Copy the example templates (actual `.env` files are Git-ignored):

```bash
cp .env.example .env
cp backend/.env.example backend/.env
# Optional: only needed to override the Vite /api proxy target
cp frontend/.env.example frontend/.env
```

Edit `.env` and `backend/.env` so `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_PORT` (defaults to **`5434`** to avoid colliding with existing PostgreSQL instances on `5433`), and `POSTGRES_DB` match `DATABASE_URL`.

### 3. Start local PostgreSQL
```bash
npm run db:up
```

Check container status:
```bash
npm run db:status
```

### 4. Generate a JWT secret and configure `backend/.env`
Generate a cryptographically random 48-byte secret:
```bash
node -e "console.log(require('crypto').randomBytes(48).toString('base64'))"
```
Paste the result into `JWT_SECRET` inside `backend/.env` (minimum 32 bytes required).

Key authentication environment variables:
- `JWT_SECRET`, `JWT_EXPIRES_IN` (`24h`), `JWT_ISSUER` (`krikbuzz-live`), `JWT_AUDIENCE` (`krikbuzz-live-api`)
- `BCRYPT_ROUNDS` (`12` default; tune on target EC2 CPU)
- `TRUST_PROXY` (`false` locally so forged `X-Forwarded-For` headers are ignored; set `1` behind a single Nginx proxy in production)
- `AUTH_RATE_LIMIT_WINDOW_MS` (`60000`), `AUTH_RATE_LIMIT_MAX_IP` (`20`), `AUTH_RATE_LIMIT_MAX_LOGIN_ACCOUNT` (`10`), `AUTH_MAX_CONCURRENT_BCRYPT` (`8`)
- `SIMULATOR_ENABLED` (`true`), `SIMULATOR_INTERVAL_MS` (`2000`, clamped `100..2500` so normal jitter stays below the official `3000ms` cadence), `SIMULATOR_LEASE_DURATION_MS` (`10000`), `SIMULATOR_LEASE_RENEW_INTERVAL_MS` (`3000`, must be `< duration / 2`)
- `WS_HEARTBEAT_INTERVAL_MS` (`30000`), `WS_RECONCILE_INTERVAL_MS` (`1000`), `WS_MAX_CONNECTIONS` (`500`), `WS_MAX_CONCURRENT_UPGRADES` (`100`), `WS_MAX_PAYLOAD_BYTES` (`16384`), `WS_MAX_BUFFERED_BYTES` (`1048576`), `WS_REPLAY_BATCH_SIZE` (`500`), `WS_MAX_REPLAY_BUFFER_EVENTS` (`500`), `WS_MAX_CONCURRENT_REPLAYS` (`20`), `WS_ALLOWED_ORIGINS` (`http://localhost:5173,http://127.0.0.1:5173`)
- `AI_PROVIDER` (`groq` primary free-tier dev provider, or `openrouter`; **no automatic cross-provider fallback**)
- `GROQ_API_KEY` (server-side only), `GROQ_BASE_URL` (`https://api.groq.com/openai/v1`), `GROQ_MODERATION_MODEL` (`openai/gpt-oss-20b`; free tier: `30 RPM`, `1,000 RPD`, `8,000 TPM`, `200,000 TPD`)
- `OPENROUTER_API_KEY` (server-side only; missing key fails closed with HTTP `503`), `OPENROUTER_BASE_URL` (`https://openrouter.ai/api/v1`), `OPENROUTER_MODERATION_MODEL`
- `AI_MODERATION_TIMEOUT_MS` (`10000`), `AI_MODERATION_MAX_CONCURRENT` (`2` default for `groq`, `8` for `openrouter`), `AI_MODERATION_MAX_REQUESTS_PER_MINUTE` (`25` default for `groq`, `120` for `openrouter`)
- `TEST_DATABASE_URL` (separate local database ending in `_test`, e.g., `krikbuzz_test`)

### 5. Create the test database, apply migrations & generate Prisma client
```bash
# Once: create separate local test database (never run integration tests against krikbuzz_dev)
docker exec krikbuzz-postgres createdb -U krikbuzz krikbuzz_test

# Apply versioned migrations to dev and test databases
# (Currently: 20261222133802_init_core_schema, 20261222134948_harden_fks_and_ai_job_fencing,
#  20261222154356_add_lossless_delivery_fields_and_hit_wicket)
npm run prisma:migrate:deploy --workspace=backend
DATABASE_URL="postgresql://krikbuzz:<password>@127.0.0.1:5434/krikbuzz_test?schema=public" npm run prisma:migrate:deploy --workspace=backend

npm run prisma:validate
npm run prisma:generate
```

### 6. Optional: Initialize an ADMIN account
Public signup **always** assigns `FAN`. To create an `ADMIN` account safely (no auto-promotion of `FAN`, no silent password overwrite):
```bash
ADMIN_EMAIL="admin@example.com" ADMIN_NAME="Match Admin" ADMIN_PASSWORD="your-strong-password" npm run admin:init --workspace=backend
```

### 7. Start the development servers
Run both backend (`http://127.0.0.1:4000`) and frontend (`http://localhost:5173`):
```bash
npm run dev
```

Or run them separately in two terminals:
```bash
npm run dev:backend
npm run dev:frontend
```

The frontend calls relative `/api/health`; Vite proxies `/api` requests to `http://127.0.0.1:4000` (matching single-origin production routing behind Nginx).

---

## Verification Commands

| Command | Purpose |
|---|---|
| `curl http://127.0.0.1:4000/api/health` | Returns `{"status":"ok"}` (`HTTP 200`) |
| `npm run typecheck` | Strict TypeScript checks for backend and frontend |
| `npm run lint` | ESLint checks for backend and frontend |
| `POST /api/auth/signup` | Creates `FAN` user, returns `201` `{ token, user }` |
| `POST /api/auth/login` | Verifies credentials, returns `200` `{ token, user }` |
| `GET /api/auth/me` | Bearer-protected profile check (`Authorization: Bearer <token>`) |
| `GET /api/matches` | Lists matches incl. permanent `demo` match summary (`isSimulated: true`) |
| `GET /api/matches/:id/balls?since=<seq>` | Returns every delivery with `seq > since` in ascending order (`RepeatableRead` snapshot) |
| `POST /api/matches/:id/simulate` | Admin-only (`401` missing auth, `403` `FAN`, `200` `ADMIN`) manual delivery step |
| `WS /ws?matchId=demo&since=<seq>` | Native WebSocket stream (live-only when `since` omitted; ordered replay when supplied) |
| `POST /api/matches/:id/predictions` | Auth-protected prediction submit (`201`, `409` duplicate/locked/stale cycle, optional `expectedCycleNumber`) |
| `GET /api/matches/:id/predictions/me` | Auth-protected eligible window + caller's personal recent prediction history |
| `GET /api/matches/:id/leaderboard?scope=all\|cycle` | Public PostgreSQL-aggregated standings (competition ranking `1, 1, 3`, no emails exposed) |
| `npx tsx backend/scripts/ws-load-test.ts` | Official 50-client native `ws` load test (measures actual client receipt latency) |
| `npm run test` | Runs all backend (unit + `krikbuzz_test` integration) & frontend Vitest tests |
| `npm run build` | Compiles backend (`backend/dist/`) and bundles frontend (`frontend/dist/`) |
| `npm run prisma:validate` | Validates Prisma schema configuration |
| `npm run prisma:generate` | Generates Prisma Client into `backend/src/generated/prisma/` |

---

## Authentication & Authorization Notes

- **Bearer tokens:** Send `Authorization: Bearer <jwt>` on protected endpoints.
- **Role enforcement:** `authenticate` loads the user's current role from PostgreSQL on every request, so revoked admin privileges and deleted accounts take effect immediately.
- **Rate limiting:** In-memory rolling windows cap auth requests per IP and per normalized login email plus concurrent bcrypt work, returning `HTTP 429` with `Retry-After`. Distributed rate limiting belongs to Phase 12 (G1 multi-instance scaling).
- **Frontend token storage:** JWTs are held **in React memory only** (not `localStorage`), minimizing persistent token exposure. Refreshing the browser clears the session and requires signing in again.

Example signup / login:
```bash
curl -X POST http://127.0.0.1:4000/api/auth/signup \
  -H "Content-Type: application/json" \
  -d '{"email":"fan@example.com","password":"StrongPassword123","name":"Cricket Fan"}'

curl -X POST http://127.0.0.1:4000/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"fan@example.com","password":"StrongPassword123"}'
```

---

## Security Overrides (Prisma Transitive Dependencies)

Root `package.json` includes two narrowly scoped npm `overrides` for Prisma `7.10.1` transitive dependencies (keeping `prisma`, `@prisma/client`, and `@prisma/adapter-pg` strictly on stable `7.10.1`):

| Parent | Package | Original → Patched | Advisory |
|---|---|---|---|
| `@prisma/config@7.10.1` | `effect` | `3.20.0` → `3.22.1` | `GHSA-7589-6fvf-x4pw` (`CWE-1333`, ReDoS in `Schema.TemplateLiteral`) |
| `prisma@7.10.1` | `mysql2` | `3.24.4` → `3.25.0` | `GHSA-f763-mv98-7rv9` (`CWE-89`, SQLi under `NO_BACKSLASH_ESCAPES`) |

- **Why:** Stable Prisma `7.10.1` is currently the latest `7.x` release and pins vulnerable exact versions (`effect@3.20.0`, `mysql2@3.24.4`). Neither vulnerable code path is reachable in our PostgreSQL-only runtime, and the overrides eliminate all 4 `npm audit` / `npm audit --omit=dev` findings without downgrading to Prisma 6 or upgrading to unstable Prisma 8 RC.
- **Note:** Because Phase 1 has no business models or migrations yet, full Prisma migration and CRUD compatibility must be re-verified during Phase 2.
- **Removal condition:** Remove each override as soon as a stable Prisma `7.x` (or later approved stable release) natively depends on `effect >= 3.22.1` and `mysql2 >= 3.25.0`. Recheck during Phase 2 and before production deployment.

---

## Safe Shutdown (Preserves Data)

Stop the dev servers with `Ctrl+C`.

Stop PostgreSQL **without deleting volumes or data**:
```bash
npm run db:stop
```

Or stop and remove the container while keeping the `krikbuzz_pg_data` volume intact:
```bash
npm run db:down
```

> Never run `docker compose down -v` unless you explicitly want to erase local database data.

---

## Documentation

Planning and architecture documents live under [`docs/`](./docs/):
- [requirements.md](./docs/requirements.md)
- [architecture.md](./docs/architecture.md)
- [database-design.md](./docs/database-design.md)
- [cricket-rules.md](./docs/cricket-rules.md)
- [api-contract.md](./docs/api-contract.md)
- [realtime-design.md](./docs/realtime-design.md)
- [ai-design.md](./docs/ai-design.md)
- [security.md](./docs/security.md)
- [testing-strategy.md](./docs/testing-strategy.md)
- [deployment.md](./docs/deployment.md)
- [roadmap.md](./docs/roadmap.md)
- [decisions.md](./docs/decisions.md)
