import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { checkBackendHealth } from '../lib/health';

type HealthState =
  | { status: 'loading' }
  | { status: 'connected'; message: string }
  | { status: 'error'; message: string };

export function HomePage() {
  const { user, isAuthenticated, logout } = useAuth();
  const [health, setHealth] = useState<HealthState>({ status: 'loading' });
  const activeRequestRef = useRef<AbortController | null>(null);

  const verifyConnection = useCallback(async () => {
    // Cancel any previous in-flight check so stale responses never overwrite newer state.
    activeRequestRef.current?.abort();
    const controller = new AbortController();
    activeRequestRef.current = controller;

    setHealth({ status: 'loading' });
    try {
      const result = await checkBackendHealth(fetch, controller.signal);
      if (controller.signal.aborted) return;

      if (result.connected) {
        setHealth({ status: 'connected', message: result.message });
      } else {
        setHealth({ status: 'error', message: result.message });
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      const isTimeout = err instanceof DOMException && err.name === 'TimeoutError';
      setHealth({
        status: 'error',
        message: isTimeout
          ? 'Health check timed out waiting for backend'
          : err instanceof Error
            ? `Unable to reach backend: ${err.message}`
            : 'Unable to reach backend API',
      });
    } finally {
      if (activeRequestRef.current === controller) {
        activeRequestRef.current = null;
      }
    }
  }, []);

  useEffect(() => {
    void verifyConnection();
    return () => activeRequestRef.current?.abort();
  }, [verifyConnection]);

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <main className="mx-auto flex min-h-screen max-w-3xl flex-col justify-center px-4 py-12 sm:px-6">
        <header className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="inline-flex items-center gap-2 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-3 py-1 text-xs font-medium text-emerald-300">
              <span>Phase 5</span>
              <span aria-hidden="true">·</span>
              <span>Live WebSocket Stream Ready</span>
            </div>

            <nav aria-label="Account" className="flex items-center gap-2 text-sm">
              {isAuthenticated && user ? (
                <>
                  <span className="text-slate-300">
                    {user.name}{' '}
                    <span className="rounded bg-slate-800 px-1.5 py-0.5 text-xs font-medium text-emerald-300">
                      {user.role}
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={logout}
                    className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-100 hover:bg-slate-700 focus-visible:outline-2 focus-visible:outline-emerald-400"
                  >
                    Sign out
                  </button>
                </>
              ) : (
                <>
                  <Link
                    to="/login"
                    className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-100 hover:bg-slate-700 focus-visible:outline-2 focus-visible:outline-emerald-400"
                  >
                    Sign in
                  </Link>
                  <Link
                    to="/signup"
                    className="rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-emerald-400 focus-visible:outline-2 focus-visible:outline-emerald-400"
                  >
                    Create account
                  </Link>
                </>
              )}
            </nav>
          </div>

          <h1 className="text-4xl font-bold tracking-tight text-white sm:text-5xl">
            Krikbuzz Live
          </h1>

          <p className="max-w-xl text-base leading-relaxed text-slate-300 sm:text-lg">
            A mobile-first, real-time cricket match centre with live ball-by-ball
            updates, fan predictions, moderation-backed chat, and grounded AI
            commentary.
          </p>

          <div>
            <Link
              to="/matches/demo"
              className="inline-flex items-center gap-2 rounded-lg bg-emerald-500 px-4 py-2.5 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-400"
            >
              <span>Open Live Match Centre (Simulated)</span>
              <span aria-hidden="true">→</span>
            </Link>
          </div>
        </header>

        <section
          aria-labelledby="status-heading"
          className="mt-8 rounded-xl border border-slate-800 bg-slate-900/70 p-5 sm:p-6"
        >
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="space-y-1">
              <h2 id="status-heading" className="text-sm font-semibold text-slate-200">
                Backend Connectivity
              </h2>

              <p role="status" aria-live="polite" className="flex items-center gap-2 text-sm">
                <span
                  aria-hidden="true"
                  className={
                    health.status === 'connected'
                      ? 'h-2.5 w-2.5 rounded-full bg-emerald-400'
                      : health.status === 'loading'
                        ? 'h-2.5 w-2.5 animate-pulse rounded-full bg-amber-400'
                        : 'h-2.5 w-2.5 rounded-full bg-rose-400'
                  }
                />
                <span
                  className={
                    health.status === 'connected'
                      ? 'text-emerald-300'
                      : health.status === 'loading'
                        ? 'text-amber-200'
                        : 'text-rose-300'
                  }
                >
                  {health.status === 'loading'
                    ? 'Checking GET /api/health...'
                    : health.message}
                </span>
              </p>
            </div>

            <button
              type="button"
              onClick={() => void verifyConnection()}
              disabled={health.status === 'loading'}
              className="inline-flex items-center justify-center rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-sm font-medium text-slate-100 transition hover:bg-slate-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-400 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {health.status === 'loading' ? 'Checking...' : 'Retry Check'}
            </button>
          </div>
        </section>

        <footer className="mt-8 space-y-1 text-xs text-slate-400">
          <p>
            Development status: local frontend, Express API, and PostgreSQL
            environment initialized.
          </p>
          <p>
            Match simulation (India vs Australia, T20) and live features will be
            implemented in subsequent phases. All future demo match data will be
            simulated.
          </p>
        </footer>
      </main>
    </div>
  );
}
