import { describe, expect, it } from 'vitest';
import {
  cleanupPushSubscriptionOnLogout,
  ensureActiveServiceWorker,
  fetchPushConfigRequest,
  getActiveSessionPushSubscriptionId,
  isSafeSwMatchPath,
  setActiveSessionPushSubscriptionId,
  urlBase64ToUint8Array,
  validateSwPushPayload,
  type ServiceWorkerContainerLike,
  type ServiceWorkerLike,
  type ServiceWorkerRegistrationLike,
} from './push';

function makeMockWorker(initialState: ServiceWorkerState) {
  const listeners = new Set<() => void>();
  const worker: ServiceWorkerLike = {
    state: initialState,
    addEventListener(_type, listener) {
      listeners.add(listener);
    },
    removeEventListener(_type, listener) {
      listeners.delete(listener);
    },
  };
  return {
    worker,
    setState(next: ServiceWorkerState) {
      worker.state = next;
      for (const l of [...listeners]) l();
    },
    listenerCount() {
      return listeners.size;
    },
  };
}

describe('frontend push helpers & service worker payload checks', () => {
  it('calls fetch with safe receiver (Chrome Illegal invocation guard)', async () => {
    const sentinel = globalThis;
    const strictFetch = function (this: unknown) {
      if (this !== sentinel && this !== undefined) {
        throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
      }
      return Promise.resolve(
        new Response(JSON.stringify({ enabled: true, vapidPublicKey: 'BPUB' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    } as typeof fetch;

    const cfg = await fetchPushConfigRequest(strictFetch);
    expect(cfg.enabled).toBe(true);
  });

  it('validates SW push payloads and blocks malicious redirect URLs', () => {
    expect(isSafeSwMatchPath('/matches/demo')).toBe(true);
    expect(isSafeSwMatchPath('https://evil.com')).toBe(false);
    expect(isSafeSwMatchPath('javascript:alert(1)')).toBe(false);
    expect(isSafeSwMatchPath('//evil.com/matches/demo')).toBe(false);
    expect(isSafeSwMatchPath('/matches/../secret')).toBe(false);

    const safe = validateSwPushPayload({
      title: 'WICKET! IND 42/1',
      body: 'Rohit Sharma (bowled) — 5.2 ov',
      tag: 'wicket:demo:c1:s32',
      url: 'https://evil.com/phish',
    });
    expect(safe?.url).toBe('/matches/demo'); // malicious external URL replaced safely
    expect(validateSwPushPayload({ title: '', body: 'x' })).toBeNull();
    expect(validateSwPushPayload(null)).toBeNull();
  });

  it('converts base64url VAPID key to Uint8Array cleanly', () => {
    const bytes = urlBase64ToUint8Array('SGVsbG8');
    expect(Array.from(bytes)).toStrictEqual([72, 101, 108, 108, 111]);
  });

  it('waits for delayed installing -> activated transition before resolving (no premature subscribe)', async () => {
    const mock = makeMockWorker('installing');
    const reg: ServiceWorkerRegistrationLike = {
      installing: mock.worker,
      waiting: null,
      active: null,
    };
    const container: ServiceWorkerContainerLike = {
      register: async () => reg,
      ready: new Promise(() => undefined), // never resolves directly; statechange drives completion
    };

    let resolved = false;
    const promise = ensureActiveServiceWorker(container, 1_000).then((r) => {
      resolved = true;
      return r;
    });

    await Promise.resolve();
    expect(resolved).toBe(false);

    mock.setState('installed');
    await Promise.resolve();
    expect(resolved).toBe(false);

    reg.installing = null;
    reg.active = mock.worker;
    mock.setState('activated');

    const active = await promise;
    expect(active.active?.state).toBe('activated');
    expect(mock.listenerCount()).toBe(0);
  });

  it('handles waiting worker activation, redundant workers, registration errors, and activation timeouts', async () => {
    // 1. Waiting worker activates cleanly.
    const waitingMock = makeMockWorker('installed');
    const waitingReg: ServiceWorkerRegistrationLike = {
      installing: null,
      waiting: waitingMock.worker,
      active: null,
    };
    const waitPromise = ensureActiveServiceWorker(
      { register: async () => waitingReg, ready: new Promise(() => undefined) },
      1_000,
    );
    waitingReg.waiting = null;
    waitingReg.active = waitingMock.worker;
    waitingMock.setState('activated');
    expect((await waitPromise).active?.state).toBe('activated');

    // 2. Redundant worker rejects immediately.
    const redundantMock = makeMockWorker('installing');
    const redundantReg: ServiceWorkerRegistrationLike = {
      installing: redundantMock.worker,
      waiting: null,
      active: null,
    };
    const redPromise = ensureActiveServiceWorker(
      { register: async () => redundantReg, ready: new Promise(() => undefined) },
      1_000,
    );
    redundantMock.setState('redundant');
    await expect(redPromise).rejects.toThrow(/redundant/i);

    // 3. Stuck installing worker times out with actionable error.
    const stuckMock = makeMockWorker('installing');
    await expect(
      ensureActiveServiceWorker(
        {
          register: async () => ({ installing: stuckMock.worker, waiting: null, active: null }),
          ready: new Promise(() => undefined),
        },
        80,
      ),
    ).rejects.toThrow(/did not activate/i);
    expect(stuckMock.listenerCount()).toBe(0);

    // 4. Registration failure surfaces clearly.
    await expect(
      ensureActiveServiceWorker({
        register: async () => {
          throw new Error('SecurityError: blocked');
        },
        ready: new Promise(() => undefined),
      }),
    ).rejects.toThrow(/Service worker registration failed/i);
  });

  it('cleans up server push subscription strictly on explicit logout', async () => {
    const calls: Array<{ url: string; method?: string; auth?: string }> = [];
    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method,
        auth: (init?.headers as Record<string, string> | undefined)?.Authorization,
      });
      return new Response(JSON.stringify({ deleted: true }), { status: 200 });
    }) as typeof fetch;

    // No active session sub ID -> no DELETE fired.
    setActiveSessionPushSubscriptionId(null);
    await cleanupPushSubscriptionOnLogout('jwt-abc', fakeFetch);
    expect(calls).toHaveLength(0);

    // Active session sub ID recorded -> DELETE fired & cleared.
    setActiveSessionPushSubscriptionId('sub-123');
    await cleanupPushSubscriptionOnLogout('jwt-abc', fakeFetch);
    expect(calls).toStrictEqual([
      { url: '/api/push/subscriptions/sub-123', method: 'DELETE', auth: 'Bearer jwt-abc' },
    ]);
    expect(getActiveSessionPushSubscriptionId()).toBeNull();
  });
});
