import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { AuthApiError, fetchMeRequest, loginRequest, signupRequest } from '../api/auth';
import { cleanupPushSubscriptionOnLogout } from '../api/push';
import type { AuthResponse, LoginPayload, PublicUser, SignupPayload } from '../types/auth';

export const AUTH_STORAGE_KEY = 'krikbuzz.auth.session';

export interface AuthState {
  token: string | null;
  user: PublicUser | null;
  isAuthenticated: boolean;
}

export interface AuthContextValue extends AuthState {
  /** True while an existing stored session is being verified via GET /api/auth/me. */
  isInitializing: boolean;
  login: (payload: LoginPayload) => Promise<PublicUser>;
  signup: (payload: SignupPayload) => Promise<PublicUser>;
  logout: () => void;
  refreshUser: () => Promise<PublicUser | null>;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

function getBrowserLocalStorage(): StorageLike | null {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

function isValidPublicUser(value: unknown): value is PublicUser {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.id === 'string' &&
    candidate.id.length > 0 &&
    typeof candidate.email === 'string' &&
    candidate.email.length > 0 &&
    typeof candidate.name === 'string' &&
    (candidate.role === 'FAN' || candidate.role === 'ADMIN')
  );
}

/**
 * Safely reads a persisted JWT + last-verified user snapshot from localStorage.
 * Malformed entries are removed immediately; storage exceptions (e.g. private browsing) fail safely.
 */
export function readStoredSession(
  storage: StorageLike | null = getBrowserLocalStorage(),
): AuthResponse | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(AUTH_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed) ||
      typeof (parsed as Record<string, unknown>).token !== 'string' ||
      ((parsed as Record<string, unknown>).token as string).trim().length === 0 ||
      !isValidPublicUser((parsed as Record<string, unknown>).user)
    ) {
      storage.removeItem(AUTH_STORAGE_KEY);
      return null;
    }
    const { token, user } = parsed as AuthResponse;
    return { token, user };
  } catch {
    try {
      storage.removeItem(AUTH_STORAGE_KEY);
    } catch {
      // Ignore storage cleanup errors.
    }
    return null;
  }
}

export function writeStoredSession(
  session: AuthResponse,
  storage: StorageLike | null = getBrowserLocalStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(AUTH_STORAGE_KEY, JSON.stringify({ token: session.token, user: session.user }));
  } catch {
    // Ignore quota or private-mode restrictions; session still stays active in memory.
  }
}

export function clearStoredSession(
  storage: StorageLike | null = getBrowserLocalStorage(),
): void {
  if (!storage) return;
  try {
    storage.removeItem(AUTH_STORAGE_KEY);
  } catch {
    // Ignore storage removal errors.
  }
}

/**
 * Only explicit auth rejections (401 expired/invalid/revoked, 403 unauthorized) invalidate
 * stored credentials. Offline errors, timeouts, 429, and 5xx outages preserve the session.
 */
export function isTerminalAuthError(err: unknown): boolean {
  return err instanceof AuthApiError && (err.status === 401 || err.status === 403);
}

export type RestoreSessionResult =
  | { outcome: 'authenticated'; state: AuthState; needsRevalidation: boolean }
  | { outcome: 'logged_out'; state: AuthState; cleared: boolean }
  | { outcome: 'aborted' };

/**
 * Verifies a stored session against GET /api/auth/me on app initialization:
 * - 200 OK       -> updates stored user with authoritative server data.
 * - 401 / 403    -> clears stored credentials and logs out.
 * - AbortError   -> leaves storage untouched (StrictMode unmount / superseded request).
 * - Network/5xx  -> preserves stored credentials and flags revalidation on reconnect.
 */
const defaultFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);

export async function restoreAuthSession(
  stored: AuthResponse,
  options: {
    storage?: StorageLike | null;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
  } = {},
): Promise<RestoreSessionResult> {
  const storage = options.storage === undefined ? getBrowserLocalStorage() : options.storage;
  const fetchImpl = options.fetchImpl ?? defaultFetch;
  try {
    const freshUser = await fetchMeRequest(stored.token, fetchImpl, options.signal);
    const updated = { token: stored.token, user: freshUser };
    writeStoredSession(updated, storage);
    return {
      outcome: 'authenticated',
      state: createAuthenticatedState(updated),
      needsRevalidation: false,
    };
  } catch (err) {
    if (options.signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
      return { outcome: 'aborted' };
    }
    if (isTerminalAuthError(err)) {
      clearStoredSession(storage);
      return {
        outcome: 'logged_out',
        state: createLoggedOutState(),
        cleared: true,
      };
    }
    // Temporary offline/network/5xx outage: keep stored credentials intact until online.
    return {
      outcome: 'authenticated',
      state: createAuthenticatedState(stored),
      needsRevalidation: true,
    };
  }
}

/**
 * Pure state-transition helpers extracted so Vitest can verify auth state transitions
 * and stale-response guarding without adding jsdom or React Testing Library.
 */
export function createAuthenticatedState(response: AuthResponse): AuthState {
  return {
    token: response.token,
    user: response.user,
    isAuthenticated: true,
  };
}

export function createLoggedOutState(): AuthState {
  return {
    token: null,
    user: null,
    isAuthenticated: false,
  };
}

/**
 * Guards against stale in-flight auth responses (e.g., user clicks Logout while Login is
 * still pending, or rapid concurrent Login calls finish out of order).
 */
export function shouldCommitSession(requestGeneration: number, currentGeneration: number): boolean {
  return requestGeneration === currentGeneration;
}

/**
 * Persists the JWT + last-verified PublicUser in localStorage so sessions survive page
 * refreshes, hard refreshes, and browser restarts until expiry or explicit logout.
 * Always re-verifies against GET /api/auth/me on mount; backend RBAC remains authoritative.
 */
export function AuthProvider({ children }: { children: ReactNode }) {
  const initialStoredRef = useRef<AuthResponse | null | undefined>(undefined);
  if (initialStoredRef.current === undefined) {
    initialStoredRef.current = readStoredSession();
  }

  const [state, setState] = useState<AuthState>(() => createLoggedOutState());
  const [isInitializing, setIsInitializing] = useState<boolean>(() => initialStoredRef.current !== null);
  const sessionGenerationRef = useRef(0);
  const activeRequestRef = useRef<AbortController | null>(null);
  const isMountedRef = useRef(true);
  const needsRevalidationRef = useRef(false);
  const tokenRef = useRef<string | null>(initialStoredRef.current?.token ?? null);

  useEffect(() => {
    tokenRef.current = state.token ?? (isInitializing ? (initialStoredRef.current?.token ?? null) : null);
  }, [isInitializing, state.token]);

  const beginRequest = useCallback(() => {
    activeRequestRef.current?.abort();
    const controller = new AbortController();
    activeRequestRef.current = controller;
    sessionGenerationRef.current += 1;
    return { controller, generation: sessionGenerationRef.current };
  }, []);

  // Re-verify persisted session on initial mount (handles StrictMode remounts safely).
  useEffect(() => {
    isMountedRef.current = true;
    const stored = readStoredSession();
    if (!stored) {
      needsRevalidationRef.current = false;
      setIsInitializing(false);
      return () => {
        isMountedRef.current = false;
        sessionGenerationRef.current += 1;
        activeRequestRef.current?.abort();
        activeRequestRef.current = null;
      };
    }

    const { controller, generation } = beginRequest();
    setIsInitializing(true);

    void restoreAuthSession(stored, { signal: controller.signal }).then((result) => {
      if (activeRequestRef.current === controller) {
        activeRequestRef.current = null;
      }
      if (result.outcome === 'aborted') return;
      if (!isMountedRef.current || !shouldCommitSession(generation, sessionGenerationRef.current)) {
        return;
      }
      needsRevalidationRef.current =
        result.outcome === 'authenticated' ? result.needsRevalidation : false;
      setState(result.state);
      setIsInitializing(false);
    });

    return () => {
      isMountedRef.current = false;
      sessionGenerationRef.current += 1;
      activeRequestRef.current?.abort();
      activeRequestRef.current = null;
    };
  }, [beginRequest]);

  // Synchronize explicit logout/login across browser tabs sharing the same origin.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onStorage = (event: StorageEvent) => {
      if (event.key !== AUTH_STORAGE_KEY && event.key !== null) return;
      const updated = readStoredSession();
      sessionGenerationRef.current += 1;
      activeRequestRef.current?.abort();
      activeRequestRef.current = null;
      needsRevalidationRef.current = false;
      if (!updated) {
        setState(createLoggedOutState());
      } else {
        setState(createAuthenticatedState(updated));
      }
      setIsInitializing(false);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const logout = useCallback(() => {
    // Clean up browser push registration ONLY on explicit Sign Out (never on page refresh/unmount)
    // so account switching on the same browser does not hit 409 ENDPOINT_ALREADY_OWNED.
    const outgoingToken = tokenRef.current;
    void cleanupPushSubscriptionOnLogout(outgoingToken);

    clearStoredSession();
    needsRevalidationRef.current = false;
    // Bump generation & abort in-flight requests so a pending login cannot restore the session.
    sessionGenerationRef.current += 1;
    activeRequestRef.current?.abort();
    activeRequestRef.current = null;
    if (isMountedRef.current) {
      setIsInitializing(false);
      setState(createLoggedOutState());
    }
  }, []);

  const login = useCallback(
    async (payload: LoginPayload): Promise<PublicUser> => {
      const { controller, generation } = beginRequest();
      try {
        const response = await loginRequest(payload, defaultFetch, controller.signal);
        if (isMountedRef.current && shouldCommitSession(generation, sessionGenerationRef.current)) {
          writeStoredSession(response);
          needsRevalidationRef.current = false;
          setIsInitializing(false);
          setState(createAuthenticatedState(response));
        }
        return response.user;
      } finally {
        if (activeRequestRef.current === controller) {
          activeRequestRef.current = null;
        }
      }
    },
    [beginRequest],
  );

  const signup = useCallback(
    async (payload: SignupPayload): Promise<PublicUser> => {
      const { controller, generation } = beginRequest();
      try {
        const response = await signupRequest(payload, defaultFetch, controller.signal);
        if (isMountedRef.current && shouldCommitSession(generation, sessionGenerationRef.current)) {
          writeStoredSession(response);
          needsRevalidationRef.current = false;
          setIsInitializing(false);
          setState(createAuthenticatedState(response));
        }
        return response.user;
      } finally {
        if (activeRequestRef.current === controller) {
          activeRequestRef.current = null;
        }
      }
    },
    [beginRequest],
  );

  const refreshUser = useCallback(async (): Promise<PublicUser | null> => {
    const token = state.token ?? readStoredSession()?.token ?? null;
    if (!token) return null;
    const { controller, generation } = beginRequest();
    try {
      const user = await fetchMeRequest(token, defaultFetch, controller.signal);
      if (isMountedRef.current && shouldCommitSession(generation, sessionGenerationRef.current)) {
        writeStoredSession({ token, user });
        needsRevalidationRef.current = false;
        setState({ token, user, isAuthenticated: true });
      }
      return user;
    } catch (err) {
      if (isTerminalAuthError(err)) {
        clearStoredSession();
        needsRevalidationRef.current = false;
        if (isMountedRef.current && shouldCommitSession(generation, sessionGenerationRef.current)) {
          setState(createLoggedOutState());
        }
        return null;
      }
      needsRevalidationRef.current = true;
      throw err;
    } finally {
      if (activeRequestRef.current === controller) {
        activeRequestRef.current = null;
      }
    }
  }, [beginRequest, state.token]);

  // Automatically re-verify with /api/auth/me once connectivity returns after an offline boot.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onOnline = () => {
      if (!needsRevalidationRef.current) return;
      void refreshUser().catch(() => {
        // Keep session preserved if backend is still briefly unreachable.
      });
    };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [refreshUser]);

  const value = useMemo<AuthContextValue>(
    () => ({ ...state, isInitializing, login, signup, logout, refreshUser }),
    [state, isInitializing, login, signup, logout, refreshUser],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside <AuthProvider>');
  }
  return ctx;
}
