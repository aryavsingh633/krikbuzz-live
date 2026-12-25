# Krikbuzz Live — Deployment Architecture (AWS EC2)

> Covers Milestone 0.15. **No cloud resources are provisioned during Phase 0.**

---

## 1. Single-Origin Production Topology

```mermaid
flowchart LR
    Users["Browsers / Evaluators\n(HTTPS + WSS)"] -->|"Ports 80/443"| Nginx["Nginx Container\n(TLS via Let's Encrypt)"]
    Nginx -->|"/* (static dist)"| SPA["React Built Assets\n(shared Docker volume)"]
    Nginx -->|"/api/*"| Backend["Backend Container\n(Express + ws + Sim + AI Worker)"]
    Nginx -->|"/ws (Upgrade)"| Backend
    Backend -->|"TCP 5432 (internal net)"| PG[("PostgreSQL 16 Container\n(Persistent EBS Volume)")]
    Backend -->|"TCP 6379 (internal net, multi-replica)"| Redis[("Redis 7 Container\n(G1 Pub/Sub + Rate Limits)")]
    Backend -->|"Outbound HTTPS"| AI["Configured AI Provider\n(Groq or OpenRouter)"]
```

- **Single public origin** (e.g., `https://krikbuzz.yourdomain.com`):
  - `/` → built React SPA (`try_files $uri /index.html` fallback for SPA routes)
  - `/api/*` → Express REST API (`proxy_pass http://backend:4000`)
  - `/ws` → Native WebSockets (`proxy_http_version 1.1`, `Upgrade`, `Connection "upgrade"`, `proxy_read_timeout 3600s`)
- PostgreSQL port `5432` is **never** exposed to the public internet (bound to Docker internal bridge network only).

---

## 2. EC2 & Infrastructure Sizing

| Component | Recommended Minimum (Demo / Eval) | Comfort Option (Heavy Traffic) |
|---|---|---|
| **Instance** | AWS EC2 `t3.small` or `t4g.small` (2 vCPU, 2 GB RAM) | `t3.medium` (2 vCPU, 4 GB RAM) |
| **OS** | Ubuntu Server 24.04 LTS | Ubuntu Server 24.04 LTS |
| **Storage** | 20–30 GB gp3 EBS | 40 GB gp3 EBS |
| **Security Group** | Inbound: `22` (your IP only), `80`, `443` | Same |
| **Rough Monthly Cost** | ~$15–20/mo (AWS Free Tier may lower first year) | ~$30–35/mo *(excl. AI provider API)* |

### Storage Growth Estimates (Pre-Measurement — Verify in Phase 10)
All figures below are **rough pre-measurement planning estimates** assuming 2.0s/ball (`~43,200` deliveries/day, `~170` cycles/day). Actual sizes will be measured in Phase 10 with `pg_total_relation_size()` after running sustained traffic.

| Table / Overhead | Est. Row Size | Est. Rows / Day | Est. Raw + Index / Day | Notes |
|---|---|---|---|---|
| `ball_deliveries` | ~350–450 B | ~43,200 | ~25–35 MB | **Never deleted during evaluation** |
| `ai_commentary` | ~250–350 B | ~43,200 | ~15–22 MB | 1 row per delivery |
| `ai_jobs` | ~450–600 B | ~43,200 | ~25–40 MB (unpruned) | Safe to prune `DONE` rows > 7 days |
| `match_cycles`, `innings`, `over_results` | ~250–400 B | ~7,300 combined | ~2–4 MB | Tiny compared to balls |
| `predictions` | ~200 B | Varies (e.g., 1k–10k) | ~0.5–3 MB | Scales with active fans |
| `chat_messages` | ~250 B | Varies (e.g., 1k–10k) | ~0.5–3 MB | Scales with active fans |
| **PostgreSQL overhead (MVCC dead tuples, WAL, TOAST, bloat)** | — | — | **~15–30% extra** | `autovacuum` reclaims dead tuples; WAL rotates automatically |
| **Combined total (rough estimate)** | — | — | **~80–130 MB / day** (~2.4–3.9 GB / month unpruned) | With `DONE` `ai_jobs` pruned after 7 days: **~55–90 MB / day** (~1.7–2.7 GB / month) |

### Disk Monitoring & Safe Retention Policy
- **Disk monitoring:** alert at **> 75% disk usage** (check `df -h` and Postgres DB size daily; 20–30 GB gp3 EBS comfortably holds months of evaluation data).
- **Safe retention:** prune only nonessential **completed** `ai_jobs` (`WHERE status = 'DONE' AND completed_at < NOW() - INTERVAL '7 days'`). Keep `FAILED` jobs for debugging. **Never delete historical `ball_deliveries` during evaluation.**
- **Vacuum/bloat:** keep PostgreSQL `autovacuum` enabled; monitor `pg_stat_user_tables.n_dead_tup` during Phase 10.

---

## 3. Docker Compose Services

| Service | Image / Build | Key Configuration |
|---|---|---|
| `db` | `postgres:16-alpine` | Persistent named volume `pg_data`, `restart: unless-stopped`, `pg_isready` healthcheck |
| `backend` | `./backend/Dockerfile` (multi-stage Node 20/22 LTS) | `depends_on: db (service_healthy)`, runs `prisma migrate deploy` on boot, `restart: unless-stopped`, healthcheck `GET /api/health/ready`, single replica in Phases 1–11 (auto-runs simulator via DB lease) |
| `nginx` | `nginx:stable-alpine` | Serves built `./frontend` static bundle + proxies `/api` and `/ws`, mounts Let's Encrypt certs read-only, `restart: unless-stopped` |
| `certbot` *(optional)* | `certbot/certbot` | Renews TLS certificates via ACME webroot challenge |

*All services join an internal Docker network `krikbuzz_net`; only `nginx` publishes host ports `80` and `443`.*

### Essential Environment Variables (Dev vs Production)

*(All names match `backend/src/config/env.ts` and `backend/.env.example`.)*

| Variable | Local Development Default | Production Recommendation |
|---|---|---|
| `NODE_ENV` / `PORT` | `development` / `4000` | `production` / `4000` |
| `DATABASE_URL` | Local Postgres (`127.0.0.1:5434/krikbuzz_dev`) | Private Docker/VPC Postgres with strong random password |
| `PG_POOL_MAX` | `10` (`1..100`) | `10`–`15` per replica *(see connection math below)* |
| `PG_POOL_IDLE_TIMEOUT_MS` | `30000` | `30000` |
| `PG_POOL_CONNECTION_TIMEOUT_MS` | `5000` | `5000` |
| `JWT_SECRET` | Random ≥32-byte secret | `openssl rand -base64 48` (never placeholder) |
| `TRUST_PROXY` | `false` | `1` (single Nginx reverse proxy hop) |
| `WS_ALLOWED_ORIGINS` | `http://localhost:5173,http://127.0.0.1:5173` | `https://<domain>` *(no `CORS_ORIGINS` var is used; single-origin Nginx serves SPA + `/api` + `/ws`)* |
| `SIMULATOR_ENABLED` / `SIMULATOR_INTERVAL_MS` | `true` / `2000` | `true` / `2500` *(validated max `2500` to keep healthy cadence ≤3s; `2000` default)* |
| `SIMULATOR_LEASE_DURATION_MS` / `SIMULATOR_LEASE_RENEW_INTERVAL_MS` | `10000` / `3000` | `10000` / `3000` *(see failover trade-off note below)* |
| `REDIS_ENABLED` / `REDIS_URL` | `false` / `redis://127.0.0.1:6379` | `true` (required for ≥2 replicas) / internal Redis URL |
| `REDIS_KEY_PREFIX` / `REDIS_RATE_LIMIT_FAIL_OPEN` | `krikbuzz:dev` / `false` | `krikbuzz:prod` / `false` *(env validation forbids `true` in production)* |
| `AI_PROVIDER` | `groq` *(or `openrouter`)* | `groq` or `openrouter` (with paid/higher quota for 24/7 commentary) |
| Provider keys & models | `GROQ_API_KEY` + `GROQ_{MODERATION,COMMENTARY,ASK,SUMMARY}_MODEL` *(or `OPENROUTER_*` equivalents)* | Same names, server-side only (never `VITE_*`) |
| Global durable AI limits | `AI_GLOBAL_MAX_REQUESTS_PER_MINUTE=25`, `AI_GLOBAL_MAX_REQUESTS_PER_DAY=900`, `AI_GLOBAL_MAX_TOKENS_PER_MINUTE=7000`, `AI_GLOBAL_MAX_TOKENS_PER_DAY=180000`, `AI_GLOBAL_MAX_CONCURRENT=2` | Match actual provider tier limits across all replicas |
| Interactive AI reserves | `AI_INTERACTIVE_RESERVED_RPM=10`, `RPD=300`, `TPM=1500`, `TPD=40000`, `CONCURRENT=1` (`< AI_GLOBAL_MAX_CONCURRENT`) | Reserve headroom for fail-closed moderation + Ask |
| Commentary worker | `AI_COMMENTARY_ENABLED=false`, `AI_COMMENTARY_BATCH_SIZE=5`, `AI_COMMENTARY_BATCH_WAIT_MS=10500`, `AI_COMMENTARY_MAX_PENDING_BACKLOG=200`, `AI_COMMENTARY_LEASE_MS=60000` | Enable only once provider quota supports continuous load |
| Innings summary worker | `AI_SUMMARY_ENABLED=true`, `AI_SUMMARY_TIMEOUT_MS=15000`, `AI_SUMMARY_MAX_ATTEMPTS=3`, `AI_SUMMARY_LEASE_MS=60000`, `AI_SUMMARY_POLL_INTERVAL_MS=1500` | Keep enabled when quota allows (~320–383/day) |
| Ask limits | `AI_ASK_TIMEOUT_MS=10000`, `AI_ASK_MAX_CONCURRENT_GLOBAL=2`, `AI_ASK_MAX_CONCURRENT_PER_IP=2`, `AI_ASK_RATE_LIMIT_PER_IP_PER_MINUTE=10` | Tune per replica *(note F-09 per-process Ask concurrency guard)* |
| Web Push (B1) | `PUSH_ENABLED=false` | `true` with `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` |
| Initial admin seed | `ADMIN_EMAIL`, `ADMIN_NAME`, `ADMIN_PASSWORD` *(CLI only)* | Used only by one-time `npm run admin:init` |

- Vite dev proxy (`frontend/vite.config.ts`) forwards both `/api` and `/ws` (`ws: true`) to `http://127.0.0.1:4000`, matching single-origin production routing behind Nginx.

### PostgreSQL Connection Pool Sizing (F-08)
Total required PostgreSQL connections:
`(replicas × PG_POOL_MAX) + migration_connections + admin_cli_connections + postgres_maintenance`

- **Local dev (1 replica):** `1 × 10 + 2 + 2 + 3 = ~17` connections (fits PostgreSQL default `max_connections=100`).
- **Production (2 replicas):** `2 × 10 + 2 (migrate deploy) + 3 (admin/psql/backups) + 5 (superuser/maintenance) = ~30` connections (leaving ~70% headroom on default `max_connections=100`).
- Graceful shutdown calls `prisma.$disconnect()` followed by `pool.end()` so restarting containers do not leak sockets.

### Simulator Failover Lease Trade-Offs
- In our Phase 14.1 abrupt `SIGKILL` failover test (run with `leaseDurationMs=6000`, `leaseRenewIntervalMs=1500`), takeover produced a **`7,468 ms`** delivery gap during the crash window (while healthy-operation 10-minute `2,500 ms` soak test achieved `0` gaps > `3,000 ms`, max DB commit gap `2,515 ms`).
- Production defaults remain **`SIMULATOR_LEASE_DURATION_MS=10000`** and **`SIMULATOR_LEASE_RENEW_INTERVAL_MS=3000`** (`renew * 2 < duration`) because shrinking leases aggressively risks false lease expiration during Node.js GC pauses or transient DB latency spikes (fencing prevents duplicate balls, but unnecessary leader churn still interrupts cadence and adds DB contention).
- On low-latency VPC PostgreSQL, `6000 / 1500` can reduce abrupt failover gaps to ~`6–8s` (vs ~`10–13s` at `10000 / 3000`), but **no lease setting guarantees ≤3s uninterrupted cadence during an abrupt leader crash**.

### Pre-Deployment AI Status & Provider Capacity Requirement
- **Durable AI quota accounting — IMPLEMENTED:** `DurableAiBudgetManager` persists reservations, actual tokens, failed calls, retries, HTTP 429 cooldowns, and conservative `UNKNOWN` crash recoveries in PostgreSQL `ai_usage_events` (migration `20261223195939_add_durable_ai_usage_events`).
- **Continuous commentary capacity math (separating measured benchmark calls vs daily estimates):**
  - *Measured 5-ball live Groq benchmark (Part 3, 1 batch per model — not a proof of sustained reliability):*
    - `qwen/qwen3.8-27b`: `431` in / `162` out / **`593` total tokens** (`118.6` tok/ball), `1,277 ms`, `5/5` valid.
    - `openai/gpt-oss-20b`: `547` in / `144` out (`10` reasoning) / **`691` total tokens** (`138.2` tok/ball), `1,457 ms`, `5/5` valid.
    - `llama-3.1-8b-instant`: HTTP `404` on the current Groq account (unavailable).
  - *Estimated daily load at `SIMULATOR_INTERVAL_MS=2500`, `batchSize=5`, ~`117.1` balls/innings (~`295` innings/day):*
    - Deliveries: `34,560`/day → `6,912` commentary batches/day (+ ~`10%` retry ≈ `7,603` RPD) + `~295` innings summaries ≈ **`~8,229` non-interactive RPD** (incl. margin).
    - Extrapolated daily tokens (with `1.1×` retry): **`~4.82M` TPD** (`qwen/qwen3.8-27b`) to **`~5.57M` TPD** (`openai/gpt-oss-20b`), plus interactive moderation & Ask reserves.
  - *Estimated daily load at default `SIMULATOR_INTERVAL_MS=2000`, `batchSize=5`:* `43,200` balls/day → `8,640` batches/day (~`9,504` w/ retries) → **`~6.0M–7.0M+` TPD** before interactive traffic.
  - **Gap vs. Groq free tier (`30 RPM`, `1,000 RPD`, `8,000 TPM`, `200,000 TPD`):** Continuous 24/7 AI commentary **cannot** run on the current free-tier quota (`1,000 RPD` / `200,000 TPD`). Keep `AI_COMMENTARY_ENABLED=false` on free-tier keys outside bounded tests; paid/higher-quota capacity is required for continuous production commentary.
  - **Deferred queue storage growth:** When commentary is enabled during sustained quota exhaustion, durable `DEFERRED_BACKLOG_PRESSURE` rows in `ai_jobs` grow at roughly **`~38–47 MB/day`** at `2.0s` cadence (**`~30–38 MB/day`** at `2.5s` cadence) until quota recovers and jobs drain.

---

## 4. Nginx WebSocket & Reverse Proxy Requirements
- Must forward:
  - `proxy_http_version 1.1;`
  - `proxy_set_header Upgrade $http_upgrade;`
  - `proxy_set_header Connection "upgrade";`
  - `proxy_set_header Host $host;`
  - `proxy_set_header X-Real-IP $remote_addr;`
  - `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`
  - `proxy_set_header X-Forwarded-Proto $scheme;`
  - `proxy_read_timeout 3600s;` and `proxy_send_timeout 60s;` (prevents Nginx from dropping idle WS connections at the 60s default!).
  - Disable buffering for `/ws` (`proxy_buffering off;`).
- Express already disables `X-Powered-By` and sends baseline `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, and `Referrer-Policy: strict-origin-when-cross-origin` on all API responses, plus `Cache-Control: no-store` on `/api/auth/*`, `/api/matches/*/predictions*`, and `/api/push/*`.
- **Do NOT enable HSTS unconditionally on local HTTP development.** Configure TLS-only headers in Nginx once HTTPS certificates are active:
  - `Strict-Transport-Security "max-age=31536000; includeSubDomains" always;` *(after HTTPS is verified)*
  - `Content-Security-Policy "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self' wss:; worker-src 'self'; manifest-src 'self'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'" always;`
  - `Permissions-Policy "microphone=(self), camera=(), geolocation=()" always;` *(preserves same-origin B3 voice Ask while denying unrelated sensors)*
- **PWA & Service Worker Nginx rules:**
  - Serve `/sw.js` (`application/javascript`), `/precache-manifest.json` (`application/json`), and `/manifest.webmanifest` (`application/manifest+json`) with `Cache-Control: no-cache` so browsers always detect versioned `dist/sw.js` updates cleanly.
  - Serve hashed static assets under `/assets/*` with `Cache-Control: public, max-age=31536000, immutable`.

---

## 5. Backups, Health Checks & Verification
- **Continuous simulator:** `restart: unless-stopped` + Docker log rotation (`max-size: 10m`, `max-file: 3`) + DB lease ensures the simulator keeps ticking 24/7 even across backend crashes or EC2 reboots.
- **Health checks:**
  - External/evaluator: `GET https://<domain>/api/health` → `{"status":"ok"}`.
  - Readiness (DB check): `GET /api/health/ready` → `200` when `SELECT 1` succeeds.
  - Public WS verification: `wscat -c "wss://<domain>/ws?matchId=demo&since=0"` (or Node `ws` script) verifies live `ball` events arrive ≤3s.
- **Database backups:** daily cron running `docker exec db pg_dump -Fc ...` to a local backup directory (or optional S3 bucket later) with 7-day retention + documented restore drill (`pg_restore`).
- **Rollout updates:** `git pull` on EC2 → `docker compose build && docker compose up -d` (Prisma migrations run cleanly on startup).

---

## 6. Scaling Analysis: What Breaks First at 100,000 Connected Fans?

*(Clearly separating **measured** single-host loopback benchmarks from **theoretical** 100k estimates.)*

- **Measured local baseline (Phase 10, `ws-scale-phase10.ts`):** `500` concurrent native `ws` clients delivered `30,000/30,000` messages at `4×` normal cadence (`500ms`) with `max=68ms`, `RSS=216 MB`, `peakPgConnections=10`.
- **Theoretical bottlenecks at 100,000 concurrent fans (in order of failure):**
  1. **Single-process WS memory, file descriptors & TLS (~10k–40k sockets/node):** Each idle TLS/WS socket uses ~20–50 KB across kernel + Node buffers (100k ≈ **2–5+ GB RAM** just for sockets). Default Linux `ulimit -n` and Nginx `worker_connections` fail first.
  2. **Fan-out CPU & event-loop blocking:** Calling `ws.send()` 100,000 times inside one Node.js loop blocks ticks past 1,000 ms (pre-serializing JSON once per ball helps, but horizontal fan-out is mandatory).
  3. **Egress network bandwidth:** At ~1 KB JSON/ball × 0.5 balls/s × 100,000 fans = **~50 MB/s (~400 Mbps)** sustained egress (spikes much higher on reconnect storms).
  4. **PostgreSQL reconnect storms:** Simultaneous `?since=N` replays from 100k clients saturate the DB pool unless fronted by a short per-match in-memory ring buffer + jittered reconnect backoff + read replicas.
  5. **In-memory rate limiters & AI quotas:** Multiple backend replicas split in-memory Maps (`5/10s` chat limiter, `AiBudgetManager`, `simulate` limiter), allowing bypasses until moved to **Redis** (planned Phase 12 / G1).
  6. **AI provider quotas & chat moderation throughput:** Even if only 1% of 100k fans chat once per minute (`1,000 msgs/min`), external LLM moderation exceeds single-key free-tier quotas immediately.
  7. **Leaderboard computation:** Single-snapshot SQL `RANK() OVER (...)` handles 1,000 settled rows in **`1.48 ms`** (measured), but 100k active predictors require materialized/cached top-N leaderboard snapshots invalidated on over settlement.
  8. **Single-instance failure risk:** One backend box restarting drops all active sockets simultaneously (mitigated by load balancer + ≥2 replicas + Redis pub/sub G1).

### Recommended Scaling Path (Architecture Ready, Not Implemented in Phase 10)
1. **Tier 1 (up to ~2k fans):** Single EC2 + Nginx + pre-serialized broadcasts + raised `ulimit -n` + read-through cache for last 500 balls.
2. **Tier 2 (2k–20k fans):** **Phase 12 G1** — Redis pub/sub across 2–4 backend replicas, Redis-backed rate limiters & durable `ai_usage_events`, cached leaderboard snapshot per over.
3. **Tier 3 (100k+ fans):** Dedicated WS gateway fleet behind ALB/NLB, Redis Cluster/pub-sub fan-out, PostgreSQL primary + read replicas, high-tier/batched moderation pipeline, CDN for static SPA assets.
6. **How G1 (Redis Pub/Sub) addresses multi-instance scaling:**
   - Run multiple backend WS nodes behind a load balancer / Nginx upstream (`ip_hash` not required!).
   - The single simulator leader (still coordinated by the PostgreSQL lease!) commits a delivery once, then publishes the serialized event to Redis channel `match:demo`.
   - Every backend instance subscribes to `match:demo` and fans out only to its locally connected slice of sockets (e.g., 10 nodes × 10k sockets each).
   - Chat & AI commentary broadcasts follow the same Redis channel; chat rate limiting can move to a Redis sorted set (`ZREMRANGEBYSCORE` + `ZCARD`) for global consistency across nodes.
   - *(Note: at 100k scale, OpenRouter/Groq also only receives 1 commentary job per ball and 1 `innings_summary` job per completed innings — not 100k — thanks to `ai_jobs` unique `dedupe_key` and `FOR UPDATE SKIP LOCKED`!)*
   - **G2 Environment Variables:** `AI_SUMMARY_ENABLED=true`, `GROQ_SUMMARY_MODEL` / `OPENROUTER_SUMMARY_MODEL` (defaults to commentary model), `AI_SUMMARY_TIMEOUT_MS=15000`, `AI_SUMMARY_MAX_ATTEMPTS=3`, `AI_SUMMARY_LEASE_MS=60000`, `AI_SUMMARY_POLL_INTERVAL_MS=1500`. Note that Groq free-tier RPD/TPD remains insufficient for continuous 24/7 commentary + ~383 daily innings summaries; higher provider quota or an approved sampling policy is required for production.
   - **B1 Web Push Environment & Browser Support:** Generate one-time VAPID keys via `npm --workspace=backend run push:vapid` (never auto-generated on startup; rotating keys invalidates existing subscriptions). Configure `PUSH_ENABLED=true`, `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT=mailto:...`, `PUSH_WORKER_CONCURRENCY=5`, `PUSH_REQUEST_TIMEOUT_MS=5000`, `PUSH_MAX_ATTEMPTS=3`, `PUSH_JOB_LEASE_MS=30000`, `PUSH_NOTIFICATION_TTL_SECONDS=180`. Requires HTTPS secure context (except `localhost` during dev). Supported on modern Chromium/Firefox/Edge desktop & Android, and iOS/iPadOS 16.4+ **only when added to the Home Screen as a web app**. OS/browser Do-Not-Disturb or disabled background notifications can prevent display even after provider `HTTP 201` acceptance.
   - **B2 Offline PWA Scorecard Serving Requirements:** Nginx must serve `/sw.js`, `/precache-manifest.json`, and `/manifest.webmanifest` with `Cache-Control: no-cache` (so browsers always detect updated builds cleanly), correct MIME types (`application/javascript`, `application/json`, `application/manifest+json`), and HTTPS enabled. Immutable hashed files under `/assets/*` may safely use long-lived `Cache-Control: public, max-age=31536000, immutable`. No additional backend environment variables, databases, or services are required for B2.
   - **B2 Known Limitations:** Offline viewing covers only the app shell and previously visited public match summaries / scorecards (up to 10 matches). Unvisited matches, live WebSocket streaming, authentication, predictions, chat, Ask the Match, push subscription mutations, and admin simulation actions require network connectivity. No offline write queuing is performed.
   - **B3 Voice Ask HTTPS & Browser Notes:** No extra backend environment variables, dependencies, or Nginx routes are required for B3. Microphone access and `SpeechRecognition` require HTTPS in production (`localhost` is treated as secure in local dev). Ensure no `Permissions-Policy: microphone=()` header blocks same-origin microphone access if restrictive security headers are added later (use `microphone=(self)` if explicitly set). Supported on modern Chromium/Edge and Safari; browsers without `SpeechRecognition` automatically fall back to text input.
   - **AI Capacity Hardening Config:** Explicitly configure `AI_GLOBAL_MAX_TOKENS_PER_DAY`, `AI_INTERACTIVE_RESERVED_TPM`, `AI_INTERACTIVE_RESERVED_TPD`, and `AI_INTERACTIVE_RESERVED_CONCURRENT` (`< AI_GLOBAL_MAX_CONCURRENT`, or `0` for explicit shared degraded mode) alongside `AI_COMMENTARY_BATCH_SIZE` and an aligned `AI_COMMENTARY_BATCH_WAIT_MS` (e.g., `10500` ms for batch size `5` at `2000–2500` ms cadence). Monitor `ai_jobs` table growth when AI commentary is enabled under sustained quota exhaustion (~`38–47 MB/day` at `2.0s` / ~`30–38 MB/day` at `2.5s` for `DEFERRED_BACKLOG_PRESSURE` rows). Keep `AI_COMMENTARY_ENABLED=false` on free-tier keys outside bounded approved tests; continuous 24/7 commentary requires paid/higher-quota capacity (~`4.82M–5.57M TPD` / ~`8,229 RPD` extrapolated from Part 3 Groq benchmark at `2.5s`, batch `5`). Use `src/scripts/benchmark-commentary.ts` (`RUN_LIVE_AI_BENCHMARK=true`, max `3` requests) for approved model comparisons and `src/scripts/recover-ai-jobs.ts` (dry-run default) for bounded historical job recovery.
   - **F-09 Per-Process Ask Concurrency Guard:** `createAskConcurrencyGuard()` remains an in-memory per-process defense-in-depth cap. Across `N` backend replicas, one IP can hold up to `N × AI_ASK_MAX_CONCURRENT_PER_IP` in-flight Ask HTTP requests simultaneously before the shared Redis IP rate limiter (`AI_ASK_RATE_LIMIT_PER_IP_PER_MINUTE`) and global durable PostgreSQL AI budget (`DurableAiBudgetManager`) enforce strict global limits.

---

## 7. Production Docker Compose Operations (Phase 11.1)

All production containers are defined in `docker-compose.prod.yml` under isolated project name `krikbuzz-live-prod-local`, separate volume `krikbuzz_prod_pg_data`, and internal bridge network `krikbuzz_prod_net`. Only `nginx` publishes a host port (`127.0.0.1:8080` locally).

### Environment Setup & Credential Persistence
```bash
cp .env.production.example .env.production
chmod 600 .env.production
# Fill strong random values for POSTGRES_PASSWORD and JWT_SECRET (openssl rand -base64 48)
```
*(Actual `.env.production` files are excluded from both Git and `.dockerignore`.)*

> **PostgreSQL Volume Credential Persistence:** PostgreSQL applies `POSTGRES_USER` and `POSTGRES_PASSWORD` **only when initializing an empty data volume**. Changing those variables in `.env.production` later does **not** change credentials inside an already-initialized `krikbuzz_prod_pg_data` volume.
> - **Retaining credentials:** Store `.env.production` securely (mode `0600`, or in a secrets manager / encrypted backup outside Git) and reuse the exact same file on every restart.
> - **Rotating PostgreSQL password safely:**
>   1. Update the role password inside PostgreSQL: `docker compose -f docker-compose.prod.yml --env-file .env.production exec postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "ALTER USER \"<user>\" WITH PASSWORD '<new-strong-password>';"`
>   2. Update `POSTGRES_PASSWORD` and `DATABASE_URL` in `.env.production`.
>   3. Recreate `backend` (and `migrate` on next run): `docker compose -f docker-compose.prod.yml --env-file .env.production up -d --force-recreate backend`.
> - **If temporary credentials are lost on a test volume:** Never reset or delete existing volumes (`down -v`). Instead, start a **separate** isolated Compose project name and volume with a fresh env file.

### Build, Validate & Start
```bash
# Validate Compose configuration
docker compose -f docker-compose.prod.yml --env-file .env.production config --quiet

# Build all multi-stage images (migrator, backend runtime, nginx + frontend SPA)
docker compose -f docker-compose.prod.yml --env-file .env.production build

# Start stack (Postgres -> Redis -> one-shot migrate -> backend -> nginx)
docker compose -f docker-compose.prod.yml --env-file .env.production up -d --wait

# Inspect service health and exit code of one-shot migrate service
docker compose -f docker-compose.prod.yml --env-file .env.production ps -a
```

### Migrations, Demo Initialization & Explicit Admin Creation
- **Migrations:** Dedicated `migrate` target executes `prisma migrate deploy` once and exits `0`; backend replicas wait on `service_completed_successfully`. Never run `migrate dev`, `db push`, or `migrate reset` in production.
- **Demo match:** Idempotently seeded on backend startup by `ensureMatchInitialized(prisma, 'demo')`.
- **Explicit admin creation** (no default admin credentials exist):
```bash
docker compose -f docker-compose.prod.yml --env-file .env.production exec \
  -e ADMIN_EMAIL=admin@yourdomain.example \
  -e ADMIN_NAME="Match Admin" \
  -e ADMIN_PASSWORD='<strong-password>' \
  backend node dist/scripts/init-admin.js
```

### Scaling, Logs, Restart & Safe Shutdown
```bash
# Scale backend horizontally to 2 replicas (Nginx dynamically resolves DNS via `resolve`)
docker compose -f docker-compose.prod.yml --env-file .env.production up -d --scale backend=2 --wait

# Follow logs per service
docker compose -f docker-compose.prod.yml --env-file .env.production logs -f backend nginx

# Restart individual services safely
docker compose -f docker-compose.prod.yml --env-file .env.production restart backend
docker compose -f docker-compose.prod.yml --env-file .env.production restart redis

# Safe stop preserving krikbuzz_prod_pg_data (NEVER add -v on production!)
docker compose -f docker-compose.prod.yml --env-file .env.production down
```

### Backups & Isolated Restore (`pg_dump -Fc` / `pg_restore`)
A Docker volume alone is **not** a complete backup strategy. Use the provided scripts:
```bash
# Create timestamped mode-0600 custom-format dump under ./backups/ (ignored by Git)
COMPOSE_FILE=docker-compose.prod.yml ENV_FILE=.env.production ./scripts/backup-db.sh

# Restore into an isolated target database (refuses krikbuzz_dev, krikbuzz_test, and missing flag)
COMPOSE_FILE=docker-compose.prod.yml ENV_FILE=.env.production ./scripts/restore-db.sh \
  --file backups/krikbuzz_krikbuzz_prod_<TIMESTAMP>.dump \
  --target-db krikbuzz_restore_verify \
  --confirm-restore
```
For public production, copy encrypted dumps off-instance daily (e.g., private S3 bucket with lifecycle retention such as 7 daily / 4 weekly backups) and test restores periodically.

### Updates & Rollback
```bash
# Update to a new image build / tag
docker compose -f docker-compose.prod.yml --env-file .env.production build
docker compose -f docker-compose.prod.yml --env-file .env.production up -d --wait

# Roll back application image tag (keep prior tagged images before deploying!)
docker tag krikbuzz-live-backend:prev krikbuzz-live-backend:local
docker tag krikbuzz-live-nginx:prev krikbuzz-live-nginx:local
docker compose -f docker-compose.prod.yml --env-file .env.production up -d --no-build backend nginx
```
> **Important:** Rolling back application images **does not** automatically reverse database migrations. Keep migrations backward-compatible (expand/contract) whenever possible, and take a verified `pg_dump -Fc` backup before applying breaking schema changes.

### Future AWS EC2 & Public HTTPS Changes Required (Not Provisioned Yet)
1. **EC2 & Security Group:** Launch Ubuntu Server 24.04 LTS (`t3.small`/`t4g.small` min, `20–30 GB` gp3 EBS). Inbound Security Group rules: `22` (your IP only), `80`, and `443`. Never expose `5432`, `6379`, or `4000`.
2. **Domain & DNS:** Point `A` record (`krikbuzz.yourdomain.com`) to the EC2 Elastic IP.
3. **Compose port & volume updates (`docker-compose.prod.yml`):**
   - Change `nginx.ports` from `127.0.0.1:8080:80` to `80:80` and `443:443`.
   - Mount Let's Encrypt certificates read-only (`./certbot/conf:/etc/letsencrypt:ro`) and ACME challenge webroot (`./certbot/www:/var/www/certbot:ro`).
   - Add an optional `certbot` service/systemd timer renewing certificates and reloading Nginx (`nginx -s reload`).
4. **Nginx TLS server block (`nginx/default.conf`):**
   - Listen on `443 ssl http2;` with `server_name krikbuzz.yourdomain.com;`, `ssl_certificate /etc/letsencrypt/live/<domain>/fullchain.pem;`, and `ssl_certificate_key /etc/letsencrypt/live/<domain>/privkey.pem;`.
   - On port `80`, serve `/.well-known/acme-challenge/` and return `301 https://$host$request_uri;` for all other routes.
   - Uncomment `add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;` **only after** HTTPS works end-to-end.
   - Tighten CSP `connect-src` from `'self' ws: wss:` to `'self' wss:`.
   - Forward `X-Forwarded-Proto https;` (already wired via `$scheme`).
5. **Production `.env.production` updates:**
   - Set `WS_ALLOWED_ORIGINS=https://krikbuzz.yourdomain.com`.
   - Keep `TRUST_PROXY=1`, `REDIS_ENABLED=true`, `REDIS_RATE_LIMIT_FAIL_OPEN=false`, `WS_RECONCILE_INTERVAL_MS=400`.
   - Configure `VAPID_*` + `PUSH_ENABLED=true` once HTTPS is live (required for Web Push & voice Ask).
   - Enable `AI_COMMENTARY_ENABLED=true` **only** once provider quota supports continuous load.
6. **Operations:** Daily encrypted off-instance `pg_dump -Fc` backups, EBS snapshots, disk alerts (>75%), and external uptime checks on `https://krikbuzz.yourdomain.com/api/health`.
