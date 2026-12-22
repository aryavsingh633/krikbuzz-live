# Krikbuzz Live

A mobile-first, real-time cricket match centre with live ball-by-ball updates, fan predictions, moderation-backed chat, and grounded AI commentary (India AI Open Round 2 — Full Stack Developer: Build).

> **Current Status:** Phase 1 complete (project initialization and local development environment).
> Authentication, database business models, cricket scoring, simulator, WebSockets, predictions, chat, and AI features are planned for Phases 2–8.
> Future `demo` match data (T20, India vs Australia) will be explicitly labeled as **simulated**.

---

## Technology Stack

- **Frontend:** React 19, Vite, TypeScript (strict), Tailwind CSS v4, React Router DOM
- **Backend:** Node.js 22+, Express 5, TypeScript (strict)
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

### 4. Validate and generate Prisma client
```bash
npm run prisma:validate
npm run prisma:generate
```

### 5. Start the development servers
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
| `npm test` | Runs Vitest tests (API health/env/DB smoke + frontend health helper) |
| `npm run build` | Compiles backend (`backend/dist/`) and bundles frontend (`frontend/dist/`) |
| `npm run prisma:validate` | Validates Prisma schema configuration |
| `npm run prisma:generate` | Generates Prisma Client into `backend/src/generated/prisma/` |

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
