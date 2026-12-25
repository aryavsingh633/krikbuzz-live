# Krikbuzz Live — Security & Reliability Guide

> Covers Milestone 0.13. Security controls are enforced on the server — frontend role checks and input hints are UX conveniences only.

---

## 1. Authentication & Authorization (M1)

- **Password hashing:** `bcrypt` with cost factor **`10`** (tuned for ~60–100 ms hashing latency — strong against brute force without starving the event loop on EC2 t3/t4g). Passwords are never logged or returned in responses.
- **JWT signing & validation:**
  - Signed with `HS256` using a high-entropy secret (`JWT_SECRET`, ≥32 bytes, validated on startup — server refuses to boot if missing or weak).
  - Payload carries minimal claims: `{ sub: userId, role: "FAN" | "ADMIN", iat, exp }`.
  - Default expiration: `24h` (`JWT_EXPIRES_IN=24h`).
  - Explicitly pass `algorithms: ['HS256']` during verification to prevent `alg: none` / algorithm-confusion attacks.
- **Role enforcement:**
  - `POST /api/auth/signup` ignores any client-supplied `role` field and hardcodes `role: 'FAN'`.
  - Admin middleware (`requireRole('ADMIN')`) verifies JWT **and** checks the user's current role (either from DB lookup for sensitive admin actions like `POST /api/matches/:id/simulate`, ensuring revoked admins lose access immediately).
  - **Admin account creation:** created solely via explicit idempotent CLI seed (`prisma/seed.ts` reading `ADMIN_EMAIL` / `ADMIN_PASSWORD` from `.env` — never hardcoded credentials in source).
- **Frontend token storage trade-off:**
  - Evaluator API contract expects `Authorization: Bearer <token>` returned in JSON (`{"token":"...","user":{...}}`), so frontend stores the JWT in `localStorage` via `AuthContext` to survive reloads while keeping strict XSS controls. *(Alternative: `HttpOnly` cookie would prevent JS token theft but conflicts with simple Bearer-only evaluators unless dual-mode is maintained; documented in [`decisions.md`](./decisions.md).)*

---

## 2. Input Validation & Injection Protection

- **Strict runtime validation:** every REST endpoint and WS query param uses reusable **zero-dependency runtime TypeScript validators** (`backend/src/utils/validators.ts`; no Zod initially). TypeScript types alone are never trusted at runtime. Unknown extra fields are stripped/ignored (prevents mass-assignment attacks like injecting `role` or `pointsAwarded`).
- **SQL injection:** 100% Prisma query builder or parameterized `$queryRaw` tagged templates (`Prisma.sql`). Zero string concatenation.
- **LLM / Prompt injection:** OpenRouter never receives DB credentials and never emits SQL. Ask the Match uses allowlisted intent enums + parameterized queries + post-generation numeric fact verification (see [`ai-design.md`](./ai-design.md)).
- **XSS prevention:**
  - All user-generated text (`user.name`, chat `text`, Ask the Match `question`/`answer`, AI commentary) is rendered via React JSX escaping.
  - **Forbidden:** `dangerouslySetInnerHTML`, `innerHTML`, or unsanitized HTML rendering.
  - Express disables `X-Powered-By` and sets baseline `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, and `Referrer-Policy: strict-origin-when-cross-origin` on all responses, plus `Cache-Control: no-store` on `/api/auth/*`, `/api/matches/*/predictions*`, and `/api/push/*`.
  - HSTS is intentionally NOT enabled on local HTTP dev. Nginx adds `Strict-Transport-Security`, `Content-Security-Policy` (restricting script/connect origins to `'self'` plus `wss:` for same origin), and `Permissions-Policy: microphone=(self)` (required for B3 voice Ask) once TLS is configured.

---

## 3. Transport, CORS & WebSocket Origin Controls

- **CORS:** explicit allowlist via `CORS_ORIGINS` (e.g., `https://your-domain.example` in prod, `http://localhost:5173` in dev). Never use `origin: '*'` with credentials.
- **WebSocket origin check (Phase 5 implemented):** during `server.on('upgrade')`, missing `Origin` headers are allowed for native CLI/evaluator WS clients, while present `Origin` headers must match `WS_ALLOWED_ORIGINS` or the request's exact `Host` header (preventing Cross-Site WebSocket Hijacking without trusting arbitrary `X-Forwarded-Host` headers). Duplicate query parameters, oversized URLs (`> 2048` chars), and inbound client messages (`1003` close / `1009` on `> 16KB`) are rejected safely.
- **Payload size caps:**
  - Express JSON body limit: `64kb`.
  - WebSocket `maxPayload`: `16kb` (clients don't send large frames).
- **HTTPS / WSS:** terminated by Nginx with Let's Encrypt TLS certificates in production.

---

## 4. Rate Limiting & Abuse Protection

| Surface | Limit | Mechanism | Response |
|---|---|---|---|
| `POST /api/matches/:id/chat` | **5 msgs / 10s per `userId`** | In-memory synchronous rolling window (reserves before async DB/AI; counts `422`/`503`) | `429 Too Many Requests` + `Retry-After` |
| `GET /api/matches/:id/chat` | 120 req / 60s per IP | Independent in-memory rolling window | `429` + `Retry-After` |
| `POST /api/auth/login` & `signup` | 15 req / 60s per IP | In-memory rolling window | `429` |
| `POST /api/matches/:id/ask` | **10 req / 60s per IP + concurrent cap** (max `2` in-flight/IP per replica, max `2` Groq / `10` OpenRouter global per replica) | Redis rolling window (`REDIS_ENABLED=true`) + per-process defense-in-depth concurrency guard (`createAskConcurrencyGuard`) + durable PostgreSQL `DurableAiBudgetManager` (`ask` interactive priority) | `429` + `Retry-After` |

*F-09 note:* Because `createAskConcurrencyGuard()` is per-process in-memory, `N` backend replicas permit up to `N × AI_ASK_MAX_CONCURRENT_PER_IP` concurrent HTTP holds per IP as defense-in-depth; global rate limits (Redis) and global AI token/request/concurrency quotas (PostgreSQL `ai_usage_events`) remain strictly coordinated across all replicas.
| Global API fallback | 120 req / 60s per IP (excluding WS/health) | Lightweight middleware | `429` |

*Use `app.set('trust proxy', 1)` behind Nginx so `req.ip` reflects the real client IP from `X-Forwarded-For` rather than `127.0.0.1`.*

---

## 5. Secrets Management & Safe Error Handling

- **Zero hardcoded secrets:** all credentials (`DATABASE_URL`, `JWT_SECRET`, `OPENROUTER_API_KEY`, `ADMIN_PASSWORD`) live exclusively in environment variables.
- **`.gitignore`:** excludes `.env`, `.env.local`, `.env.production` while committing `.env.example` templates with placeholder values only.
- **Error handler (`middleware/errorHandler.ts`):**
  - Maps Prisma unique violations (`P2002`) → `409 Conflict` with clean message.
  - Maps malformed JSON syntax errors → `400 Bad Request`.
  - Never returns stack traces, SQL queries, env vars, or upstream OpenRouter API keys to clients in production.
  - Logs structured errors server-side (redacting `authorization`, `password`, and API key headers).

---

## 6. Reliability, Concurrency & Lifecycle Safety

- **Database integrity:** foreign keys, `CHECK` constraints (where beneficial), and `UNIQUE` constraints act as the final defense against race conditions (`seq`, one prediction per over, one commentary per ball, one `over_result` per over).
- **Transaction safety:** consistent lock ordering (`matches` → `innings`) prevents deadlocks. Short transactions (never hold a DB transaction open across an OpenRouter HTTP call!).
- **Graceful shutdown (`SIGTERM` / `SIGINT`):**
  1. Stop accepting new HTTP connections and stop simulator timer loop (wait for any in-flight delivery tx to commit cleanly).
  2. Stop AI worker claiming new jobs.
  3. Close active WS connections cleanly (`code 1001 Going Away`).
  4. Disconnect Prisma pool and exit `0` within 10s timeout.
- **Restart recovery:** simulator rebuilds match state from PostgreSQL; AI worker reclaims any `PROCESSING` job with `lease_until < NOW()`; clients reconnect with `since=<lastSeq>` and lose zero balls.

---

## 9. Web Push Security & SSRF Protections (Phase 13.1 — B1)
- **Outbound SSRF defense:** `validatePushEndpoint()` requires HTTPS only, rejects embedded credentials, non-443 ports, raw IP literals (loopback/private/link-local/metadata), and `localhost`/`.internal` hostnames, and matches strictly against an explicit browser push-provider allowlist (`fcm.googleapis.com`, `android.googleapis.com`, `updates.push.services.mozilla.com`, `web.push.apple.com`, `*.push.apple.com`, `*.notify.windows.com`, `*.push.services.mozilla.com`). Re-checked immediately before every `webpush.sendNotification()` call.
- **Ownership & secret hygiene:** Push endpoints are uniquely bound to one user (`409 ENDPOINT_ALREADY_OWNED` blocks silent reassignment across account switches). API list/register responses return only `endpointOrigin` (never the secret endpoint path, `p256dh`, or `auth` keys). `VAPID_PRIVATE_KEY` stays strictly server-side and is never exposed via `VITE_*` or `/api/push/config`.
- **Service worker safety (`frontend/public/sw.js`):** Never caches authenticated API responses, JWTs, or private user data. Strictly validates push payloads and restricts click navigation to same-origin `/matches/<id>` paths.
- **Delivery guarantee honesty:** External push providers cannot guarantee exactly-once delivery across ambiguous network timeouts; stable notification `tag` values (`wicket:<matchId>:c<cycle>:s<seq>`) and persistent `push_notification_deliveries` tracking minimize duplicates. Provider acceptance (`HTTP 201`) does not guarantee device display when browser/OS background notifications are disabled.

---

## 10. PWA Cache Privacy & Integrity Protections (Phase 13.2 — B2)
- **Strict GET-only same-origin allowlist:** `frontend/public/sw.js` caches only `GET /api/matches` and `GET /api/matches/:id/scorecard` (no query strings, exact ID regex `/^[A-Za-z0-9_-]{1,64}$/`). All non-GET requests and cross-origin URLs bypass the service worker completely.
- **Credential & private-route exclusion:** Requests bearing an `Authorization` header are never cached even on allowlisted URLs. `/api/auth/*`, `/api/push/*`, `/predictions*`, `/chat*`, `/ask*`, `/simulate*`, `/leaderboard*`, `/balls*`, `/commentary*`, `/innings-summaries*`, `/ws`, and Vite dev/HMR assets are explicitly excluded from caching.
- **Response integrity checks:** Only HTTP `200` `application/json` responses passing structural validation (`matchId`, finite `cycleNumber`, finite `lastSeq`, array `innings` / `matches`) are stored; HTML error pages, opaque responses, and malformed payloads are rejected.
- **Monotonic snapshot protection:** Older delayed responses (`cycleNumber` or `lastSeq` below cached state) cannot overwrite newer persisted scorecards.
- **Safe cache lifecycle & isolation:** `activate` deletes only obsolete `krikbuzz-shell-*` and superseded `krikbuzz-scorecards-*` caches; unrelated caches and active B1 push subscriptions are never cleared. JWT sessions persist in `localStorage` (`krikbuzz.auth.session`) for reload survival (re-verified via uncached `GET /api/auth/me` on mount) and are never stored in Service Worker Cache Storage.
- **HTTPS requirement:** Production installation, Service Workers, and Web Push require HTTPS secure contexts (`localhost` is treated as secure for local development only).

---

## 11. Voice Input & Text-to-Speech Privacy (Phase 13.3 — B3)
- **Explicit permission & visible state:** Microphone recognition never starts automatically on page load — only after an explicit click on the Voice button. Active sessions display a visible `Listening` indicator (text + pulsing dot) plus **Stop Listening** and **Cancel** controls.
- **No audio upload or storage:** Raw microphone audio is never recorded, uploaded, stored, or logged by the Krikbuzz backend. Only the user-confirmed text question is sent to `POST /api/matches/:id/ask`.
- **Browser-vendor speech processing disclosure:** Built-in browser speech recognition may send audio to the browser vendor's speech service (e.g. Google/Apple). This limitation is disclosed directly in the Ask UI.
- **Safe rendering & offline isolation:** Transcripts and answers render strictly as plain React text (zero `dangerouslySetInnerHTML`). Neither audio nor voice transcripts are cached in Service Worker Cache Storage or queued offline.
- **Permission denial & rate-limit preservation:** `not-allowed` / `service-not-allowed` set a clear error state without retry loops. Voice-originated questions cannot bypass `MAX_ASK_QUESTION_LENGTH` (300 chars), rate limits, or AI quota controls.

### AI Hardening Security Notes
- **Contextual numeric validation:** `innings-summary.validation.ts` binds over counts (`"17 overs"`, `"3 overs"`) and target numbers (`"target of 188"`) strictly to their grammatical contexts so they never expand general numeric allowlists.
- **Interactive quota isolation:** Background workers (`commentary`, `innings_summary`) cannot drain interactive `RPM`/`RPD`/`TPM`/`TPD`/`concurrency` reserves protecting fail-closed chat moderation and Ask the Match.
- **Opt-in live benchmark & recovery safety:** `benchmark-commentary.ts` refuses to make external AI calls unless `RUN_LIVE_AI_BENCHMARK=true`. `recover-ai-jobs.ts` defaults to `--dry-run`, never logs secrets/payloads, and skips rows that already have canonical outputs or permanent configuration errors.
