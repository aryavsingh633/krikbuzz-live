import type {
  AuthResponse,
  LoginPayload,
  PublicUser,
  SignupPayload,
} from '../types/auth';

export const AUTH_REQUEST_TIMEOUT_MS = 10_000;

// Wrapper ensures globalThis.fetch is never invoked with an invalid `this` receiver in browsers.
const defaultFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);

export class AuthApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, message: string, code: string) {
    super(message);
    this.name = 'AuthApiError';
    this.status = status;
    this.code = code;
  }
}

function isPublicUser(value: unknown): value is PublicUser {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.id === 'string' &&
    typeof candidate.email === 'string' &&
    typeof candidate.name === 'string' &&
    (candidate.role === 'FAN' || candidate.role === 'ADMIN')
  );
}

function isAuthResponse(value: unknown): value is AuthResponse {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.token === 'string' && candidate.token.length > 0 && isPublicUser(candidate.user);
}

async function authFetch<T>(
  url: string,
  init: RequestInit,
  parse: (data: unknown) => T,
  fetchImpl: typeof fetch = defaultFetch,
  timeoutMs: number = AUTH_REQUEST_TIMEOUT_MS,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new DOMException(`Request timed out after ${timeoutMs}ms`, 'TimeoutError'));
  }, timeoutMs);

  const callerSignal = init.signal;
  const onCallerAbort = () => controller.abort(callerSignal?.reason);
  if (callerSignal?.aborted) {
    controller.abort(callerSignal.reason);
  } else {
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
  }

  try {
    const res = await fetchImpl(url, {
      ...init,
      headers: {
        Accept: 'application/json',
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...init.headers,
      },
      signal: controller.signal,
    });

    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }

    if (!res.ok) {
      const errorObj = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : null;
      const fallbackMessage =
        res.status === 429
          ? 'Too many attempts. Please wait a moment and try again.'
          : `Request failed with HTTP ${res.status}`;
      const message =
        typeof errorObj?.error === 'string' && errorObj.error.trim().length > 0
          ? errorObj.error
          : fallbackMessage;
      const code = typeof errorObj?.code === 'string' ? errorObj.code : `HTTP_${res.status}`;
      throw new AuthApiError(res.status, message, code);
    }

    return parse(body);
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', onCallerAbort);
  }
}

function parseAuthResponse(data: unknown): AuthResponse {
  if (!isAuthResponse(data)) {
    throw new AuthApiError(500, 'Unexpected authentication response from server', 'INVALID_RESPONSE');
  }
  return data;
}

export function signupRequest(
  payload: SignupPayload,
  fetchImpl: typeof fetch = defaultFetch,
  signal?: AbortSignal,
): Promise<AuthResponse> {
  return authFetch(
    '/api/auth/signup',
    { method: 'POST', body: JSON.stringify(payload), signal },
    parseAuthResponse,
    fetchImpl,
  );
}

export function loginRequest(
  payload: LoginPayload,
  fetchImpl: typeof fetch = defaultFetch,
  signal?: AbortSignal,
): Promise<AuthResponse> {
  return authFetch(
    '/api/auth/login',
    { method: 'POST', body: JSON.stringify(payload), signal },
    parseAuthResponse,
    fetchImpl,
  );
}

export function fetchMeRequest(
  token: string,
  fetchImpl: typeof fetch = defaultFetch,
  signal?: AbortSignal,
): Promise<PublicUser> {
  return authFetch(
    '/api/auth/me',
    { method: 'GET', headers: { Authorization: `Bearer ${token}` }, signal },
    (data) => {
      if (typeof data !== 'object' || data === null || !isPublicUser((data as Record<string, unknown>).user)) {
        throw new AuthApiError(500, 'Unexpected user profile response', 'INVALID_RESPONSE');
      }
      return (data as { user: PublicUser }).user;
    },
    fetchImpl,
  );
}
