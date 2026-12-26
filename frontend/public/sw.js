/* global self, URL, caches, fetch, Response, Headers, AbortController, setTimeout, clearTimeout */
/**
 * Krikbuzz Live — Single Origin-Root Service Worker.
 *
 * Capabilities:
 * - Phase 13.1 (B1): Web Push wicket notifications (`push` & `notificationclick`).
 * - Phase 13.2 (B2): Offline PWA app-shell precaching & public-only scorecard caching.
 *
 * Security & correctness guarantees:
 * - Strictly GET-only, same-origin allowlist; requests carrying `Authorization` are never cached.
 * - Never caches `/api/auth/*`, `/api/push/*`, `/predictions`, `/chat`, `/ask`, `/simulate`,
 *   `/leaderboard`, `/balls`, `/commentary`, `/innings-summaries`, `/ws`, or Vite HMR dev assets.
 * - Validates parsed JSON shape and rejects stale snapshots (`cycleNumber`, `lastSeq`) before storing.
 * - Uses versioned cache prefixes (`krikbuzz-shell-*`, `krikbuzz-scorecards-v1`) and deletes only
 *   obsolete Krikbuzz caches during activation, preserving unrelated caches and active push subscriptions.
 * - Preserves strict B1 push payload validation and same-origin `/matches/<id>` click navigation.
 */
'use strict';

const SHELL_CACHE_PREFIX = 'krikbuzz-shell-';
const SHELL_META_CACHE_KEY = '/__krikbuzz_shell_meta__';
const SCORECARD_CACHE_PREFIX = 'krikbuzz-scorecards-';
const SCORECARD_CACHE_NAME = 'krikbuzz-scorecards-v1';
const MAX_CACHED_SCORECARDS = 10;
const NETWORK_TIMEOUT_MS = 4000;
const SYNCED_AT_HEADER = 'X-Krikbuzz-Synced-At';
const CACHE_SOURCE_HEADER = 'X-Krikbuzz-Cache-Source';
const PUBLIC_MATCH_ID_RE = /^\/api\/matches\/([A-Za-z0-9_-]{1,64})\/scorecard$/;

// Stamped by Vite production build (`frontend/vite.config.ts`) so each asset change produces
// byte-different `dist/sw.js` output and survives SW idle termination/restart immediately.
const EMBEDDED_SHELL_VERSION = null;

let activeShellCacheName = EMBEDDED_SHELL_VERSION
  ? `${SHELL_CACHE_PREFIX}${EMBEDDED_SHELL_VERSION}`
  : null;

// ============================================================================
// B1 Push Notification Validation (preserved verbatim from Phase 13.1)
// ============================================================================

function isSafeMatchPath(raw) {
  if (typeof raw !== 'string') return false;
  if (raw.length < 10 || raw.length > 128) return false;
  if (!raw.startsWith('/matches/') || raw.startsWith('//')) return false;
  if (raw.includes('..') || raw.includes('\\') || raw.includes('?') || raw.includes('#')) {
    return false;
  }
  return /^\/matches\/[A-Za-z0-9_-]{1,64}$/.test(raw);
}

function parsePushPayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.title !== 'string' || typeof raw.body !== 'string') return null;
  const title = raw.title.trim().slice(0, 100);
  const body = raw.body.trim().slice(0, 220);
  if (!title || !body) return null;
  const tag =
    typeof raw.tag === 'string' && raw.tag.trim().length > 0 && raw.tag.length <= 128
      ? raw.tag.trim()
      : 'krikbuzz-wicket';
  const safePath = isSafeMatchPath(raw.url) ? raw.url : '/matches/demo';
  return { title, body, tag, url: safePath };
}

self.addEventListener('push', (event) => {
  if (!event.data) return;
  let parsed;
  try {
    parsed = parsePushPayload(event.data.json());
  } catch {
    return;
  }
  if (!parsed) return;

  event.waitUntil(
    self.registration.showNotification(parsed.title, {
      body: parsed.body,
      tag: parsed.tag,
      renotify: false,
      data: { url: parsed.url },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const rawUrl = event.notification && event.notification.data ? event.notification.data.url : '';
  const safePath = isSafeMatchPath(rawUrl) ? rawUrl : '/matches/demo';
  const targetUrl = new URL(safePath, self.location.origin).href;

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        try {
          const clientUrl = new URL(client.url);
          if (clientUrl.origin === self.location.origin && clientUrl.pathname === safePath) {
            return client.focus();
          }
        } catch {
          // ignore malformed client URL
        }
      }
      for (const client of windowClients) {
        try {
          const clientUrl = new URL(client.url);
          if (clientUrl.origin === self.location.origin && typeof client.navigate === 'function') {
            return client
              .navigate(targetUrl)
              .then((navigated) => (navigated ? navigated.focus() : undefined));
          }
        } catch {
          // ignore
        }
      }
      if (typeof self.clients.openWindow === 'function') {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    }),
  );
});

// ============================================================================
// B2 Offline PWA App Shell & Public Scorecard Caching
// ============================================================================

function isDevOrInternalPath(url) {
  const p = url.pathname;
  if (
    p === '/sw.js' ||
    p === '/precache-manifest.json' ||
    p.startsWith('/@vite') ||
    p.startsWith('/@fs') ||
    p.startsWith('/@react-refresh') ||
    p.startsWith('/node_modules/') ||
    p.startsWith('/src/')
  ) {
    return true;
  }
  if (url.searchParams.has('t') || url.searchParams.has('import') || url.searchParams.has('direct')) {
    return true;
  }
  return false;
}

function classifyPublicApiPath(url) {
  if (url.search) return null;
  if (url.pathname === '/api/matches') return 'matches';
  if (PUBLIC_MATCH_ID_RE.test(url.pathname)) return 'scorecard';
  return null;
}

function isStaticShellAssetPath(pathname) {
  return (
    pathname.startsWith('/assets/') ||
    pathname.startsWith('/icons/') ||
    pathname === '/manifest.webmanifest'
  );
}

function isValidPrecacheManifest(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  if (typeof data.version !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(data.version)) {
    return false;
  }
  if (!Array.isArray(data.assets) || data.assets.length === 0) return false;
  for (const entry of data.assets) {
    if (
      typeof entry !== 'string' ||
      !entry.startsWith('/') ||
      entry.startsWith('//') ||
      entry.includes('..') ||
      entry.startsWith('/api/')
    ) {
      return false;
    }
  }
  return true;
}

function isValidMatchesPayload(data) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.matches)) return false;
  return data.matches.every(
    (m) =>
      m &&
      typeof m === 'object' &&
      typeof m.id === 'string' &&
      typeof m.cycleNumber === 'number' &&
      Number.isFinite(m.cycleNumber) &&
      typeof m.lastSeq === 'number' &&
      Number.isFinite(m.lastSeq),
  );
}

function isValidScorecardPayload(data) {
  return Boolean(
    data &&
      typeof data === 'object' &&
      typeof data.matchId === 'string' &&
      typeof data.cycleNumber === 'number' &&
      Number.isFinite(data.cycleNumber) &&
      typeof data.lastSeq === 'number' &&
      Number.isFinite(data.lastSeq) &&
      Array.isArray(data.innings),
  );
}

/**
 * Prevents older snapshots (e.g. from delayed responses or stale edge replicas) from overwriting
 * newer persisted cycle/sequence state already saved in Cache Storage.
 */
function shouldReplaceCachedPayload(kind, cachedData, incomingData) {
  if (!cachedData) return true;
  if (kind === 'scorecard') {
    if (incomingData.cycleNumber > cachedData.cycleNumber) return true;
    if (incomingData.cycleNumber < cachedData.cycleNumber) return false;
    return incomingData.lastSeq >= cachedData.lastSeq;
  }
  if (kind === 'matches') {
    const cachedById = new Map();
    for (const m of cachedData.matches || []) {
      cachedById.set(m.id, m);
    }
    for (const m of incomingData.matches || []) {
      const prev = cachedById.get(m.id);
      if (!prev) continue;
      if (m.cycleNumber < prev.cycleNumber) return false;
      if (m.cycleNumber === prev.cycleNumber && m.lastSeq < prev.lastSeq) return false;
    }
    return true;
  }
  return true;
}

function fetchWithTimeout(request, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(request, { ...init, signal: controller.signal }).finally(() => {
    clearTimeout(timer);
  });
}

function cloneJsonResponse(payload, syncedAt, source) {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  if (syncedAt) headers.set(SYNCED_AT_HEADER, syncedAt);
  if (source) headers.set(CACHE_SOURCE_HEADER, source);
  return new Response(JSON.stringify(payload), { status: 200, headers });
}

async function pruneScorecardCache(cache) {
  const keys = await cache.keys();
  const scorecardEntries = [];
  for (const req of keys) {
    const reqUrl = new URL(req.url);
    if (!PUBLIC_MATCH_ID_RE.test(reqUrl.pathname)) continue;
    const res = await cache.match(req);
    const ts = res ? Date.parse(res.headers.get(SYNCED_AT_HEADER) || '') : 0;
    scorecardEntries.push({ req, ts: Number.isFinite(ts) ? ts : 0 });
  }
  if (scorecardEntries.length <= MAX_CACHED_SCORECARDS) return;
  scorecardEntries.sort((a, b) => a.ts - b.ts);
  const removeCount = scorecardEntries.length - MAX_CACHED_SCORECARDS;
  for (let i = 0; i < removeCount; i += 1) {
    await cache.delete(scorecardEntries[i].req);
  }
}

async function getSortedShellCacheKeys() {
  const keys = await caches.keys();
  const shellKeys = keys.filter((k) => k.startsWith(SHELL_CACHE_PREFIX));
  const metaList = await Promise.all(
    shellKeys.map(async (key) => {
      let installedAt = 0;
      try {
        const cache = await caches.open(key);
        const metaRes = await cache.match(SHELL_META_CACHE_KEY);
        if (metaRes) {
          const meta = await metaRes.json().catch(() => null);
          if (meta && typeof meta.installedAt === 'number' && Number.isFinite(meta.installedAt)) {
            installedAt = meta.installedAt;
          }
        }
      } catch {
        // Ignore unreadable metadata entries and fall back to active cache name ordering.
      }
      return { key, installedAt };
    }),
  );

  // Order strictly by active embedded version first, then recorded install timestamp (never by
  // content-hash lexicographic order), with deterministic fallback only when metadata is absent.
  metaList.sort((a, b) => {
    if (a.key === activeShellCacheName && b.key !== activeShellCacheName) return -1;
    if (b.key === activeShellCacheName && a.key !== activeShellCacheName) return 1;
    if (a.installedAt !== b.installedAt) return b.installedAt - a.installedAt;
    return a.key.localeCompare(b.key);
  });
  return metaList.map((m) => m.key);
}

async function findInShellCaches(requestPath) {
  if (requestPath === SHELL_META_CACHE_KEY) return null;
  const shellKeys = await getSortedShellCacheKeys();
  for (const key of shellKeys) {
    const cache = await caches.open(key);
    const match = await cache.match(requestPath);
    if (match) return match;
  }
  return null;
}

async function handlePublicApiFetch(request, kind) {
  const cache = await caches.open(SCORECARD_CACHE_NAME);
  try {
    const networkRes = await fetchWithTimeout(request.url, { cache: 'no-store' }, NETWORK_TIMEOUT_MS);
    if (!networkRes.ok) {
      // Gateway/server outage: serve last known saved public snapshot if available.
      if (networkRes.status >= 502 && networkRes.status <= 504) {
        const cached = await cache.match(request.url);
        if (cached) {
          const data = await cached.json().catch(() => null);
          if (data) {
            return cloneJsonResponse(data, cached.headers.get(SYNCED_AT_HEADER), 'cache');
          }
        }
      }
      return networkRes;
    }

    const contentType = networkRes.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      return networkRes;
    }

    const data = await networkRes.clone().json().catch(() => null);
    const valid = kind === 'scorecard' ? isValidScorecardPayload(data) : isValidMatchesPayload(data);
    if (!valid) {
      return networkRes;
    }

    const syncedAt = new Date().toISOString();
    const existingRes = await cache.match(request.url);
    const existingData = existingRes ? await existingRes.json().catch(() => null) : null;
    const existingValid =
      existingData &&
      (kind === 'scorecard'
        ? isValidScorecardPayload(existingData)
        : isValidMatchesPayload(existingData));

    if (!existingValid || shouldReplaceCachedPayload(kind, existingData, data)) {
      await cache.put(request.url, cloneJsonResponse(data, syncedAt, 'cache'));
      if (kind === 'scorecard') {
        await pruneScorecardCache(cache);
      }
      return cloneJsonResponse(data, syncedAt, 'network');
    }

    // Incoming payload was older than cached snapshot; return authoritative newer cache metadata.
    return cloneJsonResponse(
      existingData,
      existingRes.headers.get(SYNCED_AT_HEADER),
      'cache',
    );
  } catch {
    const cached = await cache.match(request.url);
    if (cached) {
      const data = await cached.json().catch(() => null);
      if (data) {
        return cloneJsonResponse(data, cached.headers.get(SYNCED_AT_HEADER), 'cache');
      }
    }
    return new Response(
      JSON.stringify({
        error: 'Offline and no saved snapshot is cached yet.',
        code: 'OFFLINE_NO_CACHE',
      }),
      {
        status: 503,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          [CACHE_SOURCE_HEADER]: 'offline-miss',
        },
      },
    );
  }
}

async function handleNavigationFetch(request) {
  try {
    const networkRes = await fetchWithTimeout(request, { cache: 'no-store' }, NETWORK_TIMEOUT_MS);
    return networkRes;
  } catch {
    const fallback = (await findInShellCaches('/index.html')) || (await findInShellCaches('/'));
    if (fallback) return fallback;
    return new Response(
      '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Krikbuzz Live — Offline</title><style>body{background:#080D17;color:#F8FAFC;font-family:system-ui,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:24px;margin:0;text-align:center}.card{max-width:420px;background:#111827;border:1px solid #1E293B;border-radius:14px;padding:24px}h1{font-size:20px;margin:0 0 8px}p{font-size:14px;color:#94A3B8;line-height:1.5;margin:0}</style></head><body><div class="card"><h1>You are offline</h1><p>Reconnect to the internet once to load Krikbuzz Live and save the latest cricket scorecard for offline viewing.</p></div></body></html>',
      { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
    );
  }
}

async function handleStaticAssetFetch(request, url) {
  const cached = await findInShellCaches(url.pathname);
  if (cached) return cached;

  const networkRes = await fetch(request);
  if (!networkRes.ok) return networkRes;

  const contentType = networkRes.headers.get('content-type') || '';
  const isExpectedType =
    url.pathname.endsWith('.js')
      ? contentType.includes('javascript')
      : url.pathname.endsWith('.css')
        ? contentType.includes('css')
        : url.pathname.endsWith('.png')
          ? contentType.includes('image/png')
          : url.pathname.endsWith('.woff2')
            ? contentType.includes('woff2') || contentType.includes('font/')
            : true;

  if (isExpectedType && networkRes.type === 'basic') {
    const cacheName = activeShellCacheName;
    if (cacheName) {
      const cache = await caches.open(cacheName);
      await cache.put(url.pathname, networkRes.clone());
    }
  }
  return networkRes;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      try {
        const res = await fetch('/precache-manifest.json', { cache: 'no-store' });
        const contentType = res.headers.get('content-type') || '';
        // Vite dev server returns 404 or index.html; skip precaching cleanly during local dev HMR.
        if (!res.ok || !contentType.includes('application/json')) {
          self.skipWaiting();
          return;
        }
        const manifest = await res.json();
        if (!isValidPrecacheManifest(manifest)) {
          throw new Error('Invalid precache manifest');
        }
        if (EMBEDDED_SHELL_VERSION && manifest.version !== EMBEDDED_SHELL_VERSION) {
          throw new Error(
            `Precache manifest version (${manifest.version}) does not match SW version (${EMBEDDED_SHELL_VERSION})`,
          );
        }
        const shellCacheName = `${SHELL_CACHE_PREFIX}${manifest.version}`;
        const cache = await caches.open(shellCacheName);
        for (const assetUrl of manifest.assets) {
          const assetRes = await fetch(assetUrl, { cache: 'reload' });
          if (!assetRes.ok) {
            throw new Error(`Failed to precache ${assetUrl} (HTTP ${assetRes.status})`);
          }
          await cache.put(assetUrl, assetRes);
        }
        await cache.put(
          SHELL_META_CACHE_KEY,
          new Response(
            JSON.stringify({ version: manifest.version, installedAt: Date.now() }),
            {
              status: 200,
              headers: { 'Content-Type': 'application/json; charset=utf-8' },
            },
          ),
        );
        activeShellCacheName = shellCacheName;
        self.skipWaiting();
      } catch (err) {
        // Re-throw only when not clearly running without a build manifest so broken prod installs abort.
        if (err instanceof TypeError) {
          // Network offline during SW install — allow B1 push lifecycle to remain intact.
          return;
        }
        throw err;
      }
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      const sortedShellKeys = await getSortedShellCacheKeys();
      const keepShell = activeShellCacheName || sortedShellKeys[0] || null;
      const retainedShells = new Set();
      if (keepShell) {
        retainedShells.add(keepShell);
      }

      // If open tabs are currently running an older bundle, keep the single immediately-previous
      // shell cache so lazy-loaded JS chunks do not 404 before those tabs refresh.
      let hasOpenClients = false;
      try {
        const windowClients = await self.clients.matchAll({
          type: 'window',
          includeUncontrolled: true,
        });
        hasOpenClients = Array.isArray(windowClients) && windowClients.length > 0;
      } catch {
        // Keep false when clients cannot be enumerated.
      }
      if (hasOpenClients) {
        const previousShell = sortedShellKeys.find((k) => k !== keepShell);
        if (previousShell) {
          retainedShells.add(previousShell);
        }
      }

      const deletions = [];
      for (const key of keys) {
        // Only ever delete obsolete Krikbuzz caches; never touch unrelated app caches.
        if (key.startsWith(SHELL_CACHE_PREFIX) && !retainedShells.has(key)) {
          deletions.push(caches.delete(key));
        } else if (key.startsWith(SCORECARD_CACHE_PREFIX) && key !== SCORECARD_CACHE_NAME) {
          deletions.push(caches.delete(key));
        }
      }
      await Promise.all(deletions);
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  if (url.origin !== self.location.origin) return;
  if (isDevOrInternalPath(url)) return;

  // Never intercept/cache requests bearing Authorization credentials.
  if (request.headers.has('Authorization')) return;

  const publicApiKind = classifyPublicApiPath(url);
  if (publicApiKind) {
    event.respondWith(handlePublicApiFetch(request, publicApiKind));
    return;
  }

  // Strictly ignore all other /api/* and /ws routes (auth, push, predictions, chat, ask, simulate).
  if (url.pathname.startsWith('/api/') || url.pathname === '/ws') {
    return;
  }

  if (request.mode === 'navigate') {
    event.respondWith(handleNavigationFetch(request));
    return;
  }

  if (isStaticShellAssetPath(url.pathname)) {
    event.respondWith(handleStaticAssetFetch(request, url));
  }
});
