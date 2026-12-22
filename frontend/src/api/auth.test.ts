import { describe, expect, it, vi } from 'vitest';
import {
  createAuthenticatedState,
  createLoggedOutState,
  shouldCommitSession,
} from '../context/AuthContext';
import { AuthApiError, fetchMeRequest, loginRequest, signupRequest } from './auth';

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
});
