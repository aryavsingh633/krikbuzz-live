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
    Backend -->|"Outbound HTTPS"| OR["OpenRouter API"]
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
| **Rough Monthly Cost** | ~$15–20/mo (AWS Free Tier may lower first year) | ~$30–35/mo *(excl. OpenRouter API)* |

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

### Essential Production Environment Variables
- `NODE_ENV=production`, `PORT=4000`
- `DATABASE_URL=postgresql://...` (strong random password)
- `JWT_SECRET` (generated with `openssl rand -base64 48`)
- `CORS_ORIGINS=https://<domain>`, `WS_ALLOWED_ORIGINS=https://<domain>`
- Vite dev proxy (`frontend/vite.config.ts`) forwards both `/api` and `/ws` (`ws: true`) to `http://127.0.0.1:4000`, matching single-origin production routing behind Nginx.
- `SIMULATOR_INTERVAL_MS=2000`, `SIMULATOR_ENABLED=true`
- `OPENROUTER_API_KEY`, `AI_COMMENTARY_MODEL`, `AI_MODERATION_MODEL`, `AI_ASK_MODEL`, `AI_COMMENTARY_ENABLED`, `AI_COMMENTARY_MAX_RPM`
- `ADMIN_EMAIL`, `ADMIN_PASSWORD` (used during initial seed only)

### Pre-Deployment AI Status & Remaining Provider Capacity Requirement (Phase 10 Hardening)
- **Durable AI quota accounting — IMPLEMENTED:** `DurableAiBudgetManager` persists reservations, actual tokens, failed calls, retries, HTTP 429 cooldowns, and conservative `UNKNOWN` crash recoveries in PostgreSQL `ai_usage_events` (migration `20261223195939_add_durable_ai_usage_events`).
- **Continuous commentary capacity math (`2.0s` cadence, `batchSize=5`):**
  - Daily deliveries: `86,400 / 2 = 43,200` deliveries/day.
  - Daily commentary batches: `43,200 / 5 = 8,640` requests/day (~`9,504` with 10% retry overhead).
  - Estimated daily commentary tokens (`280 + batchSize * 160 = 1,080` tokens/batch, matching `createCommentaryService` estimator): **~10.26M tokens/day** (before interactive moderation and Ask traffic).
  - **Gap vs. Groq free tier (`30 RPM`, `1,000 RPD`, `8,000 TPM`, `200,000 TPD`, reserving `300 RPD` / `40,000 TPD` interactive):** Free-tier background reserve (`600 RPD` / `140,000 TPD`) covers **`6.3%` of daily batches** and **`1.4%` of estimated daily tokens**. Startup diagnostics (`assessCommentaryCapacity`) now log this shortfall explicitly when commentary is enabled.
  - **Practical options (approval required before changing provider/billing):**
    1. *Paid tier / higher quota* sized for ≥10,000 RPD & ≥11M+ TPD (keeps 100% live AI commentary coverage).
    2. *Approved sampling policy* (e.g., key moments: wickets, boundaries, end-of-over summaries) while keeping free-tier reserves for moderation and Ask.
    3. *Larger batch size* (`batchSize=10` halves RPD to ~4,320/day, still above free-tier RPD/TPD).
  - Never silently sample deliveries or substitute deterministic play-by-play text as AI commentary.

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
- Add security headers (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Strict-Transport-Security` once HTTPS works, minimal CSP).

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
   - **AI Capacity Hardening Config:** Explicitly configure `AI_GLOBAL_MAX_TOKENS_PER_DAY`, `AI_INTERACTIVE_RESERVED_TPM`, `AI_INTERACTIVE_RESERVED_TPD`, and `AI_INTERACTIVE_RESERVED_CONCURRENT` (`< AI_GLOBAL_MAX_CONCURRENT`, or `0` for explicit shared degraded mode) alongside `AI_COMMENTARY_BATCH_SIZE` and an aligned `AI_COMMENTARY_BATCH_WAIT_MS` (e.g., `10500` ms for batch size `5` at `2000–2500` ms cadence). Monitor `ai_jobs` table growth when AI commentary is enabled under sustained quota exhaustion (~`38–47 MB/day` for `DEFERRED_BACKLOG_PRESSURE` rows). Keep `AI_COMMENTARY_ENABLED=false` on free-tier keys outside bounded approved tests; continuous 24/7 commentary requires paid/higher-quota capacity (~`3.89M–8.06M TPD`, ~`4,427–10,210 RPD` depending on model and batch size). Use `src/scripts/benchmark-commentary.ts` (`RUN_LIVE_AI_BENCHMARK=true`, max `3` requests) for approved model comparisons and `src/scripts/recover-ai-jobs.ts` (dry-run default) for bounded historical job recovery.
