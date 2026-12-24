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

export interface AuthState {
  token: string | null;
  user: PublicUser | null;
  isAuthenticated: boolean;
}

export interface AuthContextValue extends AuthState {
  login: (payload: LoginPayload) => Promise<PublicUser>;
  signup: (payload: SignupPayload) => Promise<PublicUser>;
  logout: () => void;
  refreshUser: () => Promise<PublicUser | null>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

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
 * Stores the JWT strictly in React memory (not localStorage/sessionStorage) to minimize
 * persistent token exposure. Refreshing the page clears the session and requires login again.
 */
export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>(createLoggedOutState);
  const sessionGenerationRef = useRef(0);
  const activeRequestRef = useRef<AbortController | null>(null);
  const isMountedRef = useRef(true);
  const tokenRef = useRef<string | null>(null);
  tokenRef.current = state.token;

  useEffect(() => {
    // React StrictMode mounts/unmounts/remounts in dev; explicitly reset flag on mount.
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      sessionGenerationRef.current += 1;
      activeRequestRef.current?.abort();
      activeRequestRef.current = null;
    };
  }, []);

  const beginRequest = useCallback(() => {
    activeRequestRef.current?.abort();
    const controller = new AbortController();
    activeRequestRef.current = controller;
    sessionGenerationRef.current += 1;
    return { controller, generation: sessionGenerationRef.current };
  }, []);

  const logout = useCallback(() => {
    // Clean up browser push registration ONLY on explicit Sign Out (never on page refresh/unmount)
    // so account switching on the same browser does not hit 409 ENDPOINT_ALREADY_OWNED.
    const outgoingToken = tokenRef.current;
    void cleanupPushSubscriptionOnLogout(outgoingToken);

    // Bump generation & abort in-flight requests so a pending login cannot restore the session.
    sessionGenerationRef.current += 1;
    activeRequestRef.current?.abort();
    activeRequestRef.current = null;
    if (isMountedRef.current) {
      setState(createLoggedOutState());
    }
  }, []);

  const login = useCallback(
    async (payload: LoginPayload): Promise<PublicUser> => {
      const { controller, generation } = beginRequest();
      try {
        const response = await loginRequest(payload, fetch, controller.signal);
        if (isMountedRef.current && shouldCommitSession(generation, sessionGenerationRef.current)) {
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
        const response = await signupRequest(payload, fetch, controller.signal);
        if (isMountedRef.current && shouldCommitSession(generation, sessionGenerationRef.current)) {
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
    if (!state.token) return null;
    const token = state.token;
    const { controller, generation } = beginRequest();
    try {
      const user = await fetchMeRequest(token, fetch, controller.signal);
      if (isMountedRef.current && shouldCommitSession(generation, sessionGenerationRef.current)) {
        setState({ token, user, isAuthenticated: true });
      }
      return user;
    } catch (err) {
      if (err instanceof AuthApiError && err.status === 401) {
        if (isMountedRef.current && shouldCommitSession(generation, sessionGenerationRef.current)) {
          setState(createLoggedOutState());
        }
        return null;
      }
      throw err;
    } finally {
      if (activeRequestRef.current === controller) {
        activeRequestRef.current = null;
      }
    }
  }, [beginRequest, state.token]);

  const value = useMemo<AuthContextValue>(
    () => ({ ...state, login, signup, logout, refreshUser }),
    [state, login, signup, logout, refreshUser],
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
