import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { fetchScorecardWithMetaRequest } from '../api/matches';
import {
  CACHE_SOURCE_HEADER,
  classifyConnectivity,
  classifyPublicApiCacheTarget,
  isNewerOrEqualScorecard,
  isValidPrecacheManifest,
  MAX_CACHED_SCORECARDS,
  SCORECARD_CACHE_NAME,
  selectObsoleteCacheKeys,
  SHELL_CACHE_PREFIX,
  SYNCED_AT_HEADER,
} from './pwa';

const PUBLIC_DIR = path.resolve(__dirname, '../../public');
const INDEX_HTML_PATH = path.resolve(__dirname, '../../index.html');
const SW_PATH = path.join(PUBLIC_DIR, 'sw.js');

const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

interface MockCacheEntry {
  url: string;
  response: Response;
}

function createMockCacheStorage() {
  const store = new Map<string, Map<string, MockCacheEntry>>();
  const caches = {
    async open(name: string) {
      let bucket = store.get(name);
      if (!bucket) {
        bucket = new Map();
        store.set(name, bucket);
      }
      return {
        async put(req: string | Request, res: Response) {
          const url = typeof req === 'string' ? req : req.url;
          bucket.set(url, { url, response: res.clone() });
        },
        async match(req: string | Request) {
          const url = typeof req === 'string' ? req : req.url;
          const entry = bucket.get(url);
          return entry ? entry.response.clone() : undefined;
        },
        async delete(req: string | Request) {
          const url = typeof req === 'string' ? req : req.url;
          return bucket.delete(url);
        },
        async keys() {
          return Array.from(bucket.keys()).map((u) => new Request(u));
        },
      };
    },
    async keys() {
      return Array.from(store.keys());
    },
    async delete(name: string) {
      return store.delete(name);
    },
  };
  return { caches, store };
}

function loadServiceWorker(options: {
  origin?: string;
  fetchImpl: typeof fetch;
  embeddedVersion?: string;
  windowClients?: Array<{ url: string; focus?: () => void; navigate?: (url: string) => Promise<unknown> }>;
}) {
  const origin = options.origin ?? 'https://krikbuzz.test';
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const { caches, store } = createMockCacheStorage();
  const skipWaiting = vi.fn();
  const claim = vi.fn(async () => undefined);
  const showNotification = vi.fn(async () => undefined);
  const openWindow = vi.fn(async () => undefined);
  const matchAll = vi.fn(async () => options.windowClients ?? []);

  const self = {
    location: { origin },
    skipWaiting,
    clients: { claim, matchAll, openWindow },
    registration: { showNotification },
    addEventListener(type: string, fn: (event: unknown) => void) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
  };

  const context = vm.createContext({
    self,
    URL,
    caches,
    fetch: options.fetchImpl,
    Response,
    Headers,
    AbortController,
    setTimeout,
    clearTimeout,
  });

  const rawCode = readFileSync(SW_PATH, 'utf8');
  const code = options.embeddedVersion
    ? rawCode.replace(
        'const EMBEDDED_SHELL_VERSION = null;',
        `const EMBEDDED_SHELL_VERSION = ${JSON.stringify(options.embeddedVersion)};`,
      )
    : rawCode;
  vm.runInContext(code, context);

  async function dispatchWaitUntil(type: string, eventInit: Record<string, unknown> = {}) {
    const promises: Promise<unknown>[] = [];
    const event = {
      ...eventInit,
      waitUntil(p: Promise<unknown>) {
        promises.push(Promise.resolve(p));
      },
    };
    for (const fn of listeners.get(type) ?? []) {
      fn(event);
    }
    await Promise.all(promises);
  }

  function dispatchFetch(request: Request): { intercepted: boolean; promise?: Promise<Response> } {
    let intercepted = false;
    let promise: Promise<Response> | undefined;
    const event = {
      request,
      respondWith(p: Promise<Response> | Response) {
        intercepted = true;
        promise = Promise.resolve(p);
      },
    };
    for (const fn of listeners.get('fetch') ?? []) {
      fn(event);
    }
    return { intercepted, promise };
  }

  return {
    listeners,
    store,
    skipWaiting,
    claim,
    showNotification,
    openWindow,
    dispatchWaitUntil,
    dispatchFetch,
  };
}

function makeScorecard(matchId: string, cycleNumber: number, lastSeq: number) {
  return {
    matchId,
    title: 'India vs Australia (Simulated T20)',
    isSimulated: true,
    cycleNumber,
    cycleStatus: 'LIVE',
    maxOvers: 20,
    lastSeq,
    resultSummary: null,
    innings: [],
  };
}

describe('Phase 13.2 (B2) — Web App Manifest & Icons', () => {
  it('defines a valid standalone manifest with required Krikbuzz fields and real PNG icons', () => {
    const raw = readFileSync(path.join(PUBLIC_DIR, 'manifest.webmanifest'), 'utf8');
    const manifest = JSON.parse(raw) as {
      id: string;
      name: string;
      short_name: string;
      description: string;
      start_url: string;
      scope: string;
      display: string;
      theme_color: string;
      background_color: string;
      icons: Array<{ src: string; sizes: string; type: string; purpose?: string }>;
    };

    expect(manifest.name).toBe('Krikbuzz Live');
    expect(manifest.short_name).toBe('Krikbuzz');
    expect(manifest.description.length).toBeGreaterThan(20);
    expect(manifest.id).toBe('/');
    expect(manifest.start_url).toBe('/matches/demo');
    expect(manifest.scope).toBe('/');
    expect(manifest.display).toBe('standalone');
    expect(manifest.theme_color).toBe('#070d18');
    expect(manifest.background_color).toBe('#070d18');

    const maskable = manifest.icons.find((i) => i.purpose === 'maskable');
    expect(maskable).toBeDefined();
    expect(manifest.icons.some((i) => i.sizes === '192x192')).toBe(true);
    expect(manifest.icons.some((i) => i.sizes === '512x512' && i.purpose === 'any')).toBe(true);

    for (const icon of manifest.icons) {
      expect(icon.src.startsWith('/icons/')).toBe(true);
      expect(icon.type).toBe('image/png');
      const [wStr, hStr] = icon.sizes.split('x');
      const buf = readFileSync(path.join(PUBLIC_DIR, icon.src));
      expect(buf.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
      expect(buf.readUInt32BE(16)).toBe(Number(wStr));
      expect(buf.readUInt32BE(20)).toBe(Number(hStr));
    }
  });

  it('wires manifest, theme-color, and mobile icons into index.html', () => {
    const html = readFileSync(INDEX_HTML_PATH, 'utf8');
    expect(html).toContain('rel="manifest" href="/manifest.webmanifest"');
    expect(html).toContain('name="theme-color" content="#070d18"');
    expect(html).toContain('rel="apple-touch-icon"');
  });
});

describe('Phase 13.2 (B2) — Pure Cache Policy & Helpers', () => {
  const origin = 'https://krikbuzz.test';

  it('allowlists only unauthenticated query-free public GET match and scorecard endpoints', () => {
    expect(classifyPublicApiCacheTarget('GET', '/api/matches', origin, false)).toBe('matches');
    expect(classifyPublicApiCacheTarget('GET', '/api/matches/demo/scorecard', origin, false)).toBe(
      'scorecard',
    );
    expect(classifyPublicApiCacheTarget('GET', '/api/matches/demo/scorecard', origin, true)).toBe(
      null,
    );
    expect(classifyPublicApiCacheTarget('POST', '/api/matches/demo/scorecard', origin, false)).toBe(
      null,
    );
    expect(
      classifyPublicApiCacheTarget('GET', '/api/matches/demo/scorecard?v=1', origin, false),
    ).toBe(null);
    expect(
      classifyPublicApiCacheTarget('GET', 'https://evil.example/api/matches', origin, false),
    ).toBe(null);

    const forbiddenPaths = [
      '/api/auth/login',
      '/api/auth/signup',
      '/api/push/config',
      '/api/push/subscriptions',
      '/api/matches/demo/predictions',
      '/api/matches/demo/predictions/me',
      '/api/matches/demo/chat',
      '/api/matches/demo/ask',
      '/api/matches/demo/simulate',
      '/api/matches/demo/leaderboard',
      '/api/matches/demo/balls',
      '/api/matches/demo/commentary',
      '/api/matches/demo/innings-summaries',
      '/ws',
      '/@vite/client',
      '/src/main.tsx?t=123',
    ];
    for (const p of forbiddenPaths) {
      expect(classifyPublicApiCacheTarget('GET', p, origin, false)).toBe(null);
    }
  });

  it('rejects invalid precache manifests and protects unrelated caches on upgrade', () => {
    expect(isValidPrecacheManifest({ version: 'abc123', assets: ['/', '/assets/app.js'] })).toBe(
      true,
    );
    expect(isValidPrecacheManifest({ version: '../bad', assets: ['/'] })).toBe(false);
    expect(isValidPrecacheManifest({ version: 'v1', assets: ['/api/matches'] })).toBe(false);
    expect(isValidPrecacheManifest({ version: 'v1', assets: ['//evil.test/a.js'] })).toBe(false);

    const obsolete = selectObsoleteCacheKeys(
      [
        `${SHELL_CACHE_PREFIX}old`,
        `${SHELL_CACHE_PREFIX}new`,
        'krikbuzz-scorecards-v0',
        SCORECARD_CACHE_NAME,
        'unrelated-vendor-cache-v9',
      ],
      `${SHELL_CACHE_PREFIX}new`,
    );
    expect(obsolete).toEqual([`${SHELL_CACHE_PREFIX}old`, 'krikbuzz-scorecards-v0']);
  });

  it('enforces monotonic snapshot ordering and accurate connectivity classification', () => {
    expect(isNewerOrEqualScorecard(null, { cycleNumber: 1, lastSeq: 0 })).toBe(true);
    expect(isNewerOrEqualScorecard({ cycleNumber: 2, lastSeq: 50 }, { cycleNumber: 2, lastSeq: 49 })).toBe(false);
    expect(isNewerOrEqualScorecard({ cycleNumber: 2, lastSeq: 50 }, { cycleNumber: 2, lastSeq: 50 })).toBe(true);
    expect(isNewerOrEqualScorecard({ cycleNumber: 2, lastSeq: 50 }, { cycleNumber: 3, lastSeq: 1 })).toBe(true);
    expect(isNewerOrEqualScorecard({ cycleNumber: 3, lastSeq: 1 }, { cycleNumber: 2, lastSeq: 999 })).toBe(false);

    expect(classifyConnectivity(false, 'offline', true)).toBe('network-offline');
    expect(classifyConnectivity(true, 'live', true)).toBe('online-live');
    expect(classifyConnectivity(true, 'reconnecting', true)).toBe('reconnecting');
    expect(classifyConnectivity(true, 'error', true)).toBe('ws-disconnected');
    expect(classifyConnectivity(true, 'error', false)).toBe('backend-unavailable');
  });

  it('reads cache source and synced-at headers via fetchScorecardWithMetaRequest', async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(JSON.stringify(makeScorecard('demo', 4, 120)), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          [CACHE_SOURCE_HEADER]: 'cache',
          [SYNCED_AT_HEADER]: '2026-12-25T00:00:00.000Z',
        },
      });
    const res = await fetchScorecardWithMetaRequest('demo', mockFetch);
    expect(res.source).toBe('cache');
    expect(res.syncedAt).toBe('2026-12-25T00:00:00.000Z');
    expect(res.scorecard.lastSeq).toBe(120);
  });
});

describe('Phase 13.2 (B2) — Service Worker Execution Behavior', () => {
  it('skips precaching cleanly in Vite dev mode when precache-manifest.json is 404', async () => {
    const sw = loadServiceWorker({
      fetchImpl: async () => new Response('Not found', { status: 404 }),
    });
    await sw.dispatchWaitUntil('install');
    expect(sw.skipWaiting).toHaveBeenCalledTimes(1);
    expect(sw.store.size).toBe(0);
  });

  it('precaches build shell assets, prunes only obsolete Krikbuzz caches, and preserves unrelated caches', async () => {
    const sw = loadServiceWorker({
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === '/precache-manifest.json') {
          return new Response(
            JSON.stringify({
              version: 'build-v2',
              assets: ['/', '/index.html', '/assets/app-abc.js'],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('asset-content', {
          status: 200,
          headers: { 'Content-Type': url.endsWith('.js') ? 'application/javascript' : 'text/html' },
        });
      },
    });

    // Seed obsolete shell cache, active scorecard cache, and unrelated cache.
    sw.store.set(`${SHELL_CACHE_PREFIX}build-v1`, new Map());
    sw.store.set(SCORECARD_CACHE_NAME, new Map());
    sw.store.set('other-app-cache', new Map());

    await sw.dispatchWaitUntil('install');
    await sw.dispatchWaitUntil('activate');

    expect(sw.store.has(`${SHELL_CACHE_PREFIX}build-v2`)).toBe(true);
    expect(sw.store.has(`${SHELL_CACHE_PREFIX}build-v1`)).toBe(false);
    expect(sw.store.has(SCORECARD_CACHE_NAME)).toBe(true);
    expect(sw.store.has('other-app-cache')).toBe(true);
    expect(sw.claim).toHaveBeenCalledTimes(1);
  });

  it('caches valid public scorecards, rejects stale/malformed payloads, enforces bound, and serves offline fallback', async () => {
    let online = true;
    let payload: unknown = makeScorecard('demo', 2, 100);
    let contentType = 'application/json';

    const sw = loadServiceWorker({
      fetchImpl: async (input) => {
        if (!online) throw new TypeError('NetworkError');
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === '/precache-manifest.json') {
          return new Response('dev', { status: 404 });
        }
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { 'Content-Type': contentType },
        });
      },
    });

    const scorecardUrl = 'https://krikbuzz.test/api/matches/demo/scorecard';

    // 1. Fresh valid scorecard cached.
    const r1 = await sw.dispatchFetch(new Request(scorecardUrl)).promise!;
    expect(r1.status).toBe(200);
    expect(r1.headers.get(CACHE_SOURCE_HEADER)).toBe('network');
    expect(r1.headers.get(SYNCED_AT_HEADER)).toBeTruthy();

    // 2. Older snapshot does NOT overwrite newer cache entry.
    payload = makeScorecard('demo', 2, 80);
    const rStale = await sw.dispatchFetch(new Request(scorecardUrl)).promise!;
    const staleBody = (await rStale.json()) as { lastSeq: number };
    expect(staleBody.lastSeq).toBe(100);
    expect(rStale.headers.get(CACHE_SOURCE_HEADER)).toBe('cache');

    // 3. Malformed payload is not stored over valid cached entry.
    payload = { broken: true };
    await sw.dispatchFetch(new Request(scorecardUrl)).promise!;

    // 4. Non-JSON HTML payload is not stored.
    contentType = 'text/html';
    payload = '<html>oops</html>';
    await sw.dispatchFetch(new Request(scorecardUrl)).promise!;

    // 5. Offline serves the preserved valid cycle 2 seq 100 scorecard.
    online = false;
    const rOffline = await sw.dispatchFetch(new Request(scorecardUrl)).promise!;
    expect(rOffline.status).toBe(200);
    expect(rOffline.headers.get(CACHE_SOURCE_HEADER)).toBe('cache');
    const offlineBody = (await rOffline.json()) as { cycleNumber: number; lastSeq: number };
    expect(offlineBody.cycleNumber).toBe(2);
    expect(offlineBody.lastSeq).toBe(100);

    // 6. Offline first-visit miss returns structured 503 OFFLINE_NO_CACHE.
    const rMiss = await sw.dispatchFetch(
      new Request('https://krikbuzz.test/api/matches/never-seen/scorecard'),
    ).promise!;
    expect(rMiss.status).toBe(503);
    expect(((await rMiss.json()) as { code: string }).code).toBe('OFFLINE_NO_CACHE');

    // 7. Bounded retention prunes oldest entries beyond MAX_CACHED_SCORECARDS.
    online = true;
    contentType = 'application/json';
    for (let i = 0; i < MAX_CACHED_SCORECARDS + 3; i += 1) {
      payload = makeScorecard(`m${i}`, 1, 10 + i);
      await sw.dispatchFetch(new Request(`https://krikbuzz.test/api/matches/m${i}/scorecard`))
        .promise!;
    }
    expect(sw.store.get(SCORECARD_CACHE_NAME)!.size).toBeLessThanOrEqual(MAX_CACHED_SCORECARDS);
  });

  it('never intercepts Authorization requests or private APIs, and preserves B1 push notifications', async () => {
    const sw = loadServiceWorker({
      fetchImpl: async () => new Response('{}', { status: 200 }),
    });

    // Authorized GET must bypass cache even on allowlisted URL.
    const authRes = sw.dispatchFetch(
      new Request('https://krikbuzz.test/api/matches/demo/scorecard', {
        headers: { Authorization: 'Bearer secret-token' },
      }),
    );
    expect(authRes.intercepted).toBe(false);

    // Private routes never intercepted.
    expect(sw.dispatchFetch(new Request('https://krikbuzz.test/api/auth/login')).intercepted).toBe(
      false,
    );
    expect(
      sw.dispatchFetch(new Request('https://krikbuzz.test/api/matches/demo/chat')).intercepted,
    ).toBe(false);
    expect(
      sw.dispatchFetch(new Request('https://krikbuzz.test/api/matches/demo/predictions/me'))
        .intercepted,
    ).toBe(false);
    expect(
      sw.dispatchFetch(new Request('https://krikbuzz.test/api/push/subscriptions')).intercepted,
    ).toBe(false);

    // B1 push handler stays intact and strictly sanitizes navigation paths.
    await sw.dispatchWaitUntil('push', {
      data: {
        json: () => ({
          title: 'WICKET! IND 42/2',
          body: 'Kohli b Starc',
          tag: 'wicket-demo-2-35',
          url: 'https://evil.example/phish',
        }),
      },
    });
    expect(sw.showNotification).toHaveBeenCalledWith('WICKET! IND 42/2', {
      body: 'Kohli b Starc',
      tag: 'wicket-demo-2-35',
      renotify: false,
      data: { url: '/matches/demo' },
    });
  });

  it('falls back to cached /index.html on offline navigation', async () => {
    const sw = loadServiceWorker({
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === '/precache-manifest.json') {
          return new Response(
            JSON.stringify({ version: 'nav-v1', assets: ['/', '/index.html'] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url === '/' || url === '/index.html') {
          return new Response('<html><div id="root">Krikbuzz</div></html>', {
            status: 200,
            headers: { 'Content-Type': 'text/html' },
          });
        }
        throw new TypeError('Offline');
      },
    });

    await sw.dispatchWaitUntil('install');

    const navReq = {
      method: 'GET',
      url: 'https://krikbuzz.test/matches/demo',
      mode: 'navigate',
      headers: new Headers(),
    } as unknown as Request;

    const navRes = await sw.dispatchFetch(navReq).promise!;
    expect(navRes.status).toBe(200);
    expect(await navRes.text()).toContain('Krikbuzz');
  });

  it('restores active shell cache immediately from embedded version after SW restart', async () => {
    const sw = loadServiceWorker({
      embeddedVersion: 'deadbeef0001',
      fetchImpl: async () => {
        const mockRes = new Response('console.log("lazy")', {
          status: 200,
          headers: { 'Content-Type': 'application/javascript' },
        });
        // Node's Response defaults `type` to 'default'; browsers set 'basic' for same-origin fetches.
        Object.defineProperty(mockRes, 'type', { value: 'basic' });
        return mockRes;
      },
    });

    // No install event fired (simulates browser waking an idle/terminated SW).
    const res = await sw.dispatchFetch(
      new Request('https://krikbuzz.test/assets/lazy-chunk-123.js'),
    ).promise!;
    expect(res.status).toBe(200);
    const cache = sw.store.get(`${SHELL_CACHE_PREFIX}deadbeef0001`);
    expect(cache).toBeDefined();
    expect(cache!.has('/assets/lazy-chunk-123.js')).toBe(true);
  });

  it('rejects install when precache-manifest.json version disagrees with embedded SW version', async () => {
    const sw = loadServiceWorker({
      embeddedVersion: 'build-aaa111',
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === '/precache-manifest.json') {
          return new Response(
            JSON.stringify({ version: 'build-bbb222', assets: ['/'] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('ok', { status: 200, headers: { 'Content-Type': 'text/html' } });
      },
    });

    await expect(sw.dispatchWaitUntil('install')).rejects.toThrow(/does not match SW version/);
    expect(sw.skipWaiting).not.toHaveBeenCalled();
  });

  it('orders shell caches by install timestamp (not hex) and preserves previous shell for open clients', async () => {
    const sw = loadServiceWorker({
      embeddedVersion: '0000newer',
      windowClients: [{ url: 'https://krikbuzz.test/matches/demo' }],
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === '/precache-manifest.json') {
          return new Response(
            JSON.stringify({ version: '0000newer', assets: ['/'] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('<html>new</html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        });
      },
    });

    // Seed two prior caches where '1111mid' was installed MORE recently than 'ffffold'
    // (reverse of lexicographic SHA-256 hex order).
    const olderBucket = new Map<string, MockCacheEntry>();
    olderBucket.set('/__krikbuzz_shell_meta__', {
      url: '/__krikbuzz_shell_meta__',
      response: new Response(JSON.stringify({ version: 'ffffold', installedAt: 1000 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    });
    const prevBucket = new Map<string, MockCacheEntry>();
    prevBucket.set('/__krikbuzz_shell_meta__', {
      url: '/__krikbuzz_shell_meta__',
      response: new Response(JSON.stringify({ version: '1111mid', installedAt: 2000 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    });
    sw.store.set(`${SHELL_CACHE_PREFIX}ffffold`, olderBucket);
    sw.store.set(`${SHELL_CACHE_PREFIX}1111mid`, prevBucket);
    sw.store.set('unrelated-origin-cache', new Map());

    await sw.dispatchWaitUntil('install');
    await sw.dispatchWaitUntil('activate');

    // Active new shell + single most recent previous shell preserved; oldest pruned; unrelated untouched.
    expect(sw.store.has(`${SHELL_CACHE_PREFIX}0000newer`)).toBe(true);
    expect(sw.store.has(`${SHELL_CACHE_PREFIX}1111mid`)).toBe(true);
    expect(sw.store.has(`${SHELL_CACHE_PREFIX}ffffold`)).toBe(false);
    expect(sw.store.has('unrelated-origin-cache')).toBe(true);
  });
});
