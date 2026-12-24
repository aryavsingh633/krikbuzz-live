// Context-safe fetch wrapper preventing Chrome "Illegal invocation" errors.
const defaultFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);

export interface PushConfigResponse {
  enabled: boolean;
  vapidPublicKey: string | null;
}

export interface SafePushSubscription {
  id: string;
  endpointOrigin: string;
  deviceLabel: string | null;
  status: 'ACTIVE' | 'DISABLED' | 'EXPIRED';
  preferences: Array<{ matchId: string; enabled: boolean }>;
  lastSuccessAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export class PushApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code?: string,
  ) {
    super(message);
    this.name = 'PushApiError';
  }
}

export function isWebPushSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    window.isSecureContext &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window
  );
}

/** Converts a base64url VAPID public key string into a Uint8Array for PushManager.subscribe(). */
export function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const buffer = new ArrayBuffer(raw.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < raw.length; i += 1) {
    bytes[i] = raw.charCodeAt(i);
  }
  return bytes;
}

/** Pure payload validator mirroring sw.js security checks (unit-testable in Node/Vitest). */
export function isSafeSwMatchPath(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  if (raw.length < 10 || raw.length > 128) return false;
  if (!raw.startsWith('/matches/') || raw.startsWith('//')) return false;
  if (raw.includes('..') || raw.includes('\\') || raw.includes('?') || raw.includes('#')) {
    return false;
  }
  return /^\/matches\/[A-Za-z0-9_-]{1,64}$/.test(raw);
}

export function validateSwPushPayload(
  raw: unknown,
): { title: string; body: string; tag: string; url: string } | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.title !== 'string' || typeof obj.body !== 'string') return null;
  const title = obj.title.trim().slice(0, 100);
  const body = obj.body.trim().slice(0, 220);
  if (!title || !body) return null;
  const tag =
    typeof obj.tag === 'string' && obj.tag.trim().length > 0 && obj.tag.length <= 128
      ? obj.tag.trim()
      : 'krikbuzz-wicket';
  const url = isSafeSwMatchPath(obj.url) ? (obj.url as string) : '/matches/demo';
  return { title, body, tag, url };
}

async function parseError(res: Response): Promise<PushApiError> {
  let message = `Push request failed (HTTP ${res.status})`;
  let code: string | undefined;
  try {
    const body = (await res.json()) as { error?: string; code?: string };
    if (typeof body.error === 'string' && body.error.trim().length > 0) message = body.error;
    if (typeof body.code === 'string') code = body.code;
  } catch {
    // ignore non-JSON body
  }
  return new PushApiError(res.status, message, code);
}

export async function fetchPushConfigRequest(
  fetchFn: typeof fetch = defaultFetch,
  signal?: AbortSignal,
): Promise<PushConfigResponse> {
  const runFetch = fetchFn;
  const res = await runFetch('/api/push/config', { cache: 'no-store', signal });
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as PushConfigResponse;
}

export async function listPushSubscriptionsRequest(
  token: string,
  fetchFn: typeof fetch = defaultFetch,
  signal?: AbortSignal,
): Promise<SafePushSubscription[]> {
  const runFetch = fetchFn;
  const res = await runFetch('/api/push/subscriptions', {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
    signal,
  });
  if (!res.ok) throw await parseError(res);
  const data = (await res.json()) as { subscriptions: SafePushSubscription[] };
  return data.subscriptions;
}

export async function registerPushSubscriptionRequest(
  token: string,
  payload: {
    endpoint: string;
    keys: { p256dh: string; auth: string };
    userAgent?: string;
    matchIds?: string[];
  },
  fetchFn: typeof fetch = defaultFetch,
): Promise<SafePushSubscription> {
  const runFetch = fetchFn;
  const res = await runFetch('/api/push/subscriptions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw await parseError(res);
  const data = (await res.json()) as { subscription: SafePushSubscription };
  return data.subscription;
}

export async function deletePushSubscriptionRequest(
  token: string,
  subscriptionId: string,
  fetchFn: typeof fetch = defaultFetch,
): Promise<void> {
  const runFetch = fetchFn;
  const res = await runFetch(`/api/push/subscriptions/${encodeURIComponent(subscriptionId)}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw await parseError(res);
}

export async function updatePushPreferenceRequest(
  token: string,
  subscriptionId: string,
  matchId: string,
  enabled: boolean,
  fetchFn: typeof fetch = defaultFetch,
): Promise<SafePushSubscription> {
  const runFetch = fetchFn;
  const res = await runFetch(
    `/api/push/subscriptions/${encodeURIComponent(subscriptionId)}/preferences`,
    {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ matchId, enabled }),
    },
  );
  if (!res.ok) throw await parseError(res);
  const data = (await res.json()) as { subscription: SafePushSubscription };
  return data.subscription;
}

export const DEFAULT_SW_ACTIVATION_TIMEOUT_MS = 10_000;

export interface ServiceWorkerLike {
  state: ServiceWorkerState;
  addEventListener(type: 'statechange', listener: () => void): void;
  removeEventListener(type: 'statechange', listener: () => void): void;
}

export interface ServiceWorkerRegistrationLike {
  installing: ServiceWorkerLike | null;
  waiting: ServiceWorkerLike | null;
  active: ServiceWorkerLike | null;
}

export interface ServiceWorkerContainerLike {
  register(scriptURL: string, options?: RegistrationOptions): Promise<ServiceWorkerRegistrationLike>;
  ready: Promise<ServiceWorkerRegistrationLike>;
}

/**
 * Waits until a registered ServiceWorker reaches `state === 'activated'` (never resolves while
 * still `installing` or `waiting`). Immediately rejects if the worker becomes `redundant` or
 * fails to activate within `timeoutMs`.
 */
export function waitForActiveServiceWorker(
  registration: ServiceWorkerRegistrationLike,
  timeoutMs: number = DEFAULT_SW_ACTIVATION_TIMEOUT_MS,
  readyPromise?: Promise<ServiceWorkerRegistrationLike>,
): Promise<ServiceWorkerRegistrationLike> {
  if (registration.active?.state === 'activated') {
    return Promise.resolve(registration);
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const watched: Array<{ worker: ServiceWorkerLike; handler: () => void }> = [];

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(timer);
      for (const { worker, handler } of watched) {
        worker.removeEventListener('statechange', handler);
      }
      fn();
    };

    const timer = globalThis.setTimeout(() => {
      finish(() =>
        reject(
          new Error(
            `Service worker did not activate within ${Math.round(timeoutMs / 1000)} seconds. Check DevTools → Application → Service Workers and try again.`,
          ),
        ),
      );
    }, Math.max(50, timeoutMs));

    const watchWorker = (worker: ServiceWorkerLike | null) => {
      if (!worker) return;
      if (worker.state === 'activated') {
        finish(() => resolve(registration));
        return;
      }
      if (worker.state === 'redundant') {
        finish(() =>
          reject(new Error('Service worker became redundant before activating. Please try again.')),
        );
        return;
      }
      const onStateChange = () => {
        if (worker.state === 'activated') {
          finish(() => resolve(registration));
        } else if (worker.state === 'redundant') {
          finish(() =>
            reject(
              new Error('Service worker became redundant before activating. Please try again.'),
            ),
          );
        } else if (registration.active?.state === 'activated') {
          finish(() => resolve(registration));
        }
      };
      worker.addEventListener('statechange', onStateChange);
      watched.push({ worker, handler: onStateChange });
    };

    // Inspect all possible lifecycle slots so installing, waiting, and activating transitions work.
    watchWorker(registration.installing);
    watchWorker(registration.waiting);
    watchWorker(registration.active);

    if (readyPromise) {
      void readyPromise
        .then((readyReg) => {
          if (readyReg.active?.state === 'activated') {
            finish(() => resolve(readyReg));
          }
        })
        .catch(() => {
          // Ignore ready rejection if statechange/timeout handles it cleanly.
        });
    }

    // If no worker slot exists at all, fail fast rather than hanging until timeout.
    if (watched.length === 0 && !settled) {
      finish(() =>
        reject(new Error('No service worker instance found after registration. Please try again.')),
      );
    }
  });
}

/**
 * Registers `/sw.js` at root scope `/` and waits until the worker is genuinely `activated`
 * before returning — preventing Chrome's "Subscription failed - no active Service Worker" error
 * on first-time subscriptions without requiring a manual page refresh.
 */
export async function ensureActiveServiceWorker(
  container?: ServiceWorkerContainerLike,
  timeoutMs: number = DEFAULT_SW_ACTIVATION_TIMEOUT_MS,
): Promise<ServiceWorkerRegistration> {
  const swContainer = container ?? navigator.serviceWorker;
  let registration: ServiceWorkerRegistrationLike;
  try {
    registration = await swContainer.register('/sw.js', { scope: '/' });
  } catch (err) {
    throw new Error(
      `Service worker registration failed: ${err instanceof Error ? err.message : 'unknown error'}`,
      { cause: err },
    );
  }
  const activeReg = await waitForActiveServiceWorker(registration, timeoutMs, swContainer.ready);
  if (activeReg.active?.state !== 'activated') {
    throw new Error('Service worker is not active yet. Please try enabling alerts again.');
  }
  return activeReg as ServiceWorkerRegistration;
}

/** Backward-compatible alias returning an activated root-scope ServiceWorkerRegistration. */
export function ensureServiceWorkerRegistered(): Promise<ServiceWorkerRegistration> {
  return ensureActiveServiceWorker();
}

// Tracks ONLY the non-secret UUID of the active push subscription registered in this tab session
// so explicit logout can cleanly unsubscribe without touching subscriptions on ordinary refreshes.
let activeSessionSubId: string | null = null;

export function setActiveSessionPushSubscriptionId(id: string | null): void {
  activeSessionSubId = id;
}

export function getActiveSessionPushSubscriptionId(): string | null {
  return activeSessionSubId;
}

/**
 * Best-effort cleanup invoked strictly on explicit user Sign Out (NEVER on page refresh/unmount).
 * Removes the outgoing user's server subscription and browser PushManager endpoint so a different
 * account can subsequently subscribe cleanly on the same browser profile.
 */
export async function cleanupPushSubscriptionOnLogout(
  outgoingToken: string | null,
  fetchFn: typeof fetch = defaultFetch,
): Promise<void> {
  const subId = activeSessionSubId;
  activeSessionSubId = null;
  if (!outgoingToken || !subId) return;

  try {
    const runFetch = fetchFn;
    await runFetch(`/api/push/subscriptions/${encodeURIComponent(subId)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${outgoingToken}` },
      keepalive: true,
    });
  } catch {
    // Non-blocking during logout: server row remains removable later from Profile.
  }

  try {
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      const reg = await navigator.serviceWorker.getRegistration('/');
      const browserSub = await reg?.pushManager.getSubscription();
      if (browserSub) {
        await browserSub.unsubscribe();
      }
    }
  } catch {
    // ignore browser unsubscribe errors during sign-out
  }
}
