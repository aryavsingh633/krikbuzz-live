import { describe, expect, it, vi } from 'vitest';
import {
  AUTH_STORAGE_KEY,
  clearStoredSession,
  createAuthenticatedState,
  createLoggedOutState,
  isTerminalAuthError,
  readStoredSession,
  restoreAuthSession,
  shouldCommitSession,
  writeStoredSession,
  type StorageLike,
} from '../context/AuthContext';
import { AuthApiError, fetchMeRequest, loginRequest, signupRequest } from './auth';

function createMemoryStorage(): StorageLike {
  const data = new Map<string, string>();
  return {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => {
      data.set(k, v);
    },
    removeItem: (k) => {
      data.delete(k);
    },
  };
}

const VALID_USER = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'fan@example.com',
  name: 'Cricket Fan',
  role: 'FAN' as const,
};

describe('frontend auth API client & state transitions', () => {
  it('handles signup and login success responses', async () => {
    const mockFetch = vi.fn<typeof fetch>().mockImplementation(async () =>
      new Response(JSON.stringify({ token: 'jwt-token-value', user: VALID_USER }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const signupRes = await signupRequest(
      { email: VALID_USER.email, password: 'ValidPassword123', name: VALID_USER.name },
      mockFetch,
    );
    expect(signupRes.token).toBe('jwt-token-value');
    expect(signupRes.user).toStrictEqual(VALID_USER);

    const loginRes = await loginRequest(
      { email: VALID_USER.email, password: 'ValidPassword123' },
      mockFetch,
    );
    expect(loginRes.user.role).toBe('FAN');
  });

  it('throws AuthApiError with status and message on 401 and 429', async () => {
    const mock401 = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ error: 'Invalid email or password', code: 'INVALID_CREDENTIALS' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await expect(
      loginRequest({ email: VALID_USER.email, password: 'wrong' }, mock401),
    ).rejects.toMatchObject({ name: 'AuthApiError', status: 401, message: 'Invalid email or password' });

    const mock429 = vi.fn<typeof fetch>().mockResolvedValue(new Response('', { status: 429 }));
    await expect(
      loginRequest({ email: VALID_USER.email, password: 'wrong' }, mock429),
    ).rejects.toMatchObject({ name: 'AuthApiError', status: 429 });
  });

  it('rejects unexpected response payloads and propagates network failures', async () => {
    const badShape = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ unexpected: true }), { status: 200 }),
    );
    await expect(
      loginRequest({ email: VALID_USER.email, password: 'ValidPassword123' }, badShape),
    ).rejects.toBeInstanceOf(AuthApiError);

    const networkErr = vi.fn<typeof fetch>().mockRejectedValue(new Error('Network down'));
    await expect(fetchMeRequest('tok', networkErr)).rejects.toThrow('Network down');
  });

  it('transitions auth state cleanly between authenticated and logged out', () => {
    const loggedIn = createAuthenticatedState({ token: 'tok', user: VALID_USER });
    expect(loggedIn).toStrictEqual({ token: 'tok', user: VALID_USER, isAuthenticated: true });

    const loggedOut = createLoggedOutState();
    expect(loggedOut).toStrictEqual({ token: null, user: null, isAuthenticated: false });
  });

  it('rejects stale in-flight auth results after logout or newer request generation', () => {
    expect(shouldCommitSession(2, 2)).toBe(true);
    expect(shouldCommitSession(1, 2)).toBe(false);
  });

  it('propagates caller abort cancellation cleanly', async () => {
    const controller = new AbortController();
    const mockFetch = vi.fn<typeof fetch>((_url, init) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Caller aborted', 'AbortError'));
        });
      });
    });

    const pending = loginRequest(
      { email: VALID_USER.email, password: 'ValidPassword123' },
      mockFetch,
      controller.signal,
    );
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('persists, reads, rejects malformed, and clears stored sessions safely', () => {
    const storage = createMemoryStorage();
    expect(readStoredSession(storage)).toBeNull();

    writeStoredSession({ token: 'tok-fan', user: VALID_USER }, storage);
    expect(readStoredSession(storage)).toStrictEqual({ token: 'tok-fan', user: VALID_USER });

    // Malformed payload is purged automatically.
    storage.setItem(AUTH_STORAGE_KEY, '{broken');
    expect(readStoredSession(storage)).toBeNull();
    expect(storage.getItem(AUTH_STORAGE_KEY)).toBeNull();

    // Missing role / bad shape is purged automatically.
    storage.setItem(AUTH_STORAGE_KEY, JSON.stringify({ token: 'tok', user: { id: 'x' } }));
    expect(readStoredSession(storage)).toBeNull();

    // Explicit clear removes the stored session.
    writeStoredSession({ token: 'tok-admin', user: { ...VALID_USER, role: 'ADMIN' } }, storage);
    clearStoredSession(storage);
    expect(readStoredSession(storage)).toBeNull();

    // Storage throwing (e.g. private browsing) never crashes auth helpers.
    const brokenStorage: StorageLike = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => {
        throw new Error('SecurityError');
      },
    };
    expect(readStoredSession(brokenStorage)).toBeNull();
    expect(() => writeStoredSession({ token: 'tok', user: VALID_USER }, brokenStorage)).not.toThrow();
    expect(() => clearStoredSession(brokenStorage)).not.toThrow();
  });

  it('restores valid session and refreshes authoritative server role via GET /api/auth/me', async () => {
    const storage = createMemoryStorage();
    const stored = { token: 'tok-valid', user: VALID_USER };
    writeStoredSession(stored, storage);

    const adminUser = { ...VALID_USER, role: 'ADMIN' as const, name: 'Updated Admin' };
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ user: adminUser }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const result = await restoreAuthSession(stored, { storage, fetchImpl: mockFetch });
    expect(result).toStrictEqual({
      outcome: 'authenticated',
      state: { token: 'tok-valid', user: adminUser, isAuthenticated: true },
      needsRevalidation: false,
    });
    expect(readStoredSession(storage)?.user.role).toBe('ADMIN');
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/auth/me',
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({ Authorization: 'Bearer tok-valid' }),
      }),
    );
  });

  it('clears stored session on 401/403 expired or invalid tokens', async () => {
    expect(isTerminalAuthError(new AuthApiError(401, 'Expired', 'TOKEN_EXPIRED'))).toBe(true);
    expect(isTerminalAuthError(new AuthApiError(403, 'Forbidden', 'FORBIDDEN'))).toBe(true);
    expect(isTerminalAuthError(new AuthApiError(503, 'Unavailable', 'SERVICE_UNAVAILABLE'))).toBe(false);
    expect(isTerminalAuthError(new AuthApiError(429, 'Rate limit', 'RATE_LIMIT'))).toBe(false);

    for (const status of [401, 403]) {
      const storage = createMemoryStorage();
      const stored = { token: 'tok-bad', user: VALID_USER };
      writeStoredSession(stored, storage);

      const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
        new Response(JSON.stringify({ error: 'Invalid token', code: 'UNAUTHORIZED' }), {
          status,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      const result = await restoreAuthSession(stored, { storage, fetchImpl: mockFetch });
      expect(result).toStrictEqual({
        outcome: 'logged_out',
        state: { token: null, user: null, isAuthenticated: false },
        cleared: true,
      });
      expect(readStoredSession(storage)).toBeNull();
    }
  });

  it('preserves stored session during temporary network outage or 503 unavailability', async () => {
    const storage = createMemoryStorage();
    const stored = { token: 'tok-offline', user: VALID_USER };
    writeStoredSession(stored, storage);

    const offlineFetch = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('Failed to fetch'));
    const offlineRes = await restoreAuthSession(stored, { storage, fetchImpl: offlineFetch });
    expect(offlineRes).toStrictEqual({
      outcome: 'authenticated',
      state: { token: 'tok-offline', user: VALID_USER, isAuthenticated: true },
      needsRevalidation: true,
    });
    expect(readStoredSession(storage)).toStrictEqual(stored);

    const down503Fetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ error: 'Down' }), { status: 503 }),
    );
    const downRes = await restoreAuthSession(stored, { storage, fetchImpl: down503Fetch });
    expect(downRes).toStrictEqual({
      outcome: 'authenticated',
      state: { token: 'tok-offline', user: VALID_USER, isAuthenticated: true },
      needsRevalidation: true,
    });
    expect(readStoredSession(storage)).toStrictEqual(stored);
  });

  it('does not clear stored session when initialization fetch is aborted (StrictMode unmount)', async () => {
    const storage = createMemoryStorage();
    const stored = { token: 'tok-abort', user: VALID_USER };
    writeStoredSession(stored, storage);

    const controller = new AbortController();
    const mockFetch = vi.fn<typeof fetch>((_url, init) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Unmounted', 'AbortError'));
        });
      });
    });

    const pending = restoreAuthSession(stored, {
      storage,
      fetchImpl: mockFetch,
      signal: controller.signal,
    });
    controller.abort();
    const result = await pending;
    expect(result).toStrictEqual({ outcome: 'aborted' });
    expect(readStoredSession(storage)).toStrictEqual(stored);
  });
});
