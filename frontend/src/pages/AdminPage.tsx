import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { fetchMatchesRequest, MatchApiError, simulateStepRequest, type SimulateStepResponse } from '../api/matches';
import { AppShell } from '../components/AppShell';
import { RefreshIcon, ShieldIcon } from '../components/Icons';
import {
  Card,
  DeliveryChip,
  ErrorBanner,
  LoadingBlock,
  SectionHeader,
  StatusPill,
} from '../components/ui';
import { useAuth } from '../context/AuthContext';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import type { MatchSummary } from '../types/realtime';

/**
 * Protected Administrator Console:
 * - Reads live match metadata from GET /api/matches.
 * - Exposes only the supported manual simulation step action: POST /api/matches/:id/simulate.
 * - Does NOT expose unsupported pause, reset, delete, or config mutation controls.
 * - Server-side RBAC enforces ADMIN role on every request regardless of UI visibility.
 */
export function AdminPage() {
  const { token, user } = useAuth();
  const isOnline = useOnlineStatus();
  const [match, setMatch] = useState<MatchSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [stepping, setStepping] = useState(false);
  const [stepResult, setStepResult] = useState<SimulateStepResponse | null>(null);
  const [stepError, setStepError] = useState<string | null>(null);
  const loadAbortRef = useRef<AbortController | null>(null);
  const stepAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  const loadMatch = useCallback(async () => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const matches = await fetchMatchesRequest(undefined, controller.signal);
      if (controller.signal.aborted || !mountedRef.current) return;
      const demo = matches.find((m) => m.id === 'demo') ?? matches[0] ?? null;
      if (!demo) {
        setError('No simulated match found in the backend.');
        setMatch(null);
      } else {
        setMatch(demo);
      }
    } catch (err) {
      if (controller.signal.aborted || !mountedRef.current) return;
      setError(err instanceof Error ? err.message : 'Unable to load simulator status');
    } finally {
      if (!controller.signal.aborted && mountedRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void loadMatch();
    return () => {
      mountedRef.current = false;
      loadAbortRef.current?.abort();
      stepAbortRef.current?.abort();
    };
  }, [loadMatch]);

  const handleStep = async () => {
    if (!isOnline || !token || !match || stepping) return;
    stepAbortRef.current?.abort();
    const controller = new AbortController();
    stepAbortRef.current = controller;
    setStepping(true);
    setStepError(null);
    try {
      const res = await simulateStepRequest(match.id, token, undefined, controller.signal);
      if (controller.signal.aborted || !mountedRef.current) return;
      setStepResult(res);
      await loadMatch();
    } catch (err) {
      if (controller.signal.aborted || !mountedRef.current) return;
      if (err instanceof MatchApiError && (err.status === 401 || err.status === 403)) {
        setStepError(
          `Authorization rejected (HTTP ${err.status}): ${err.message}. Verify your administrator session is active.`,
        );
      } else {
        setStepError(err instanceof Error ? err.message : 'Simulation step failed');
      }
    } finally {
      if (mountedRef.current && stepAbortRef.current === controller) setStepping(false);
    }
  };

  const inn = match?.currentInnings ?? null;

  return (
    <AppShell maxWidth="xl">
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <ShieldIcon className="h-5 w-5 text-emerald-400" />
              <h1 className="text-2xl font-bold tracking-tight text-white">Admin Console</h1>
              <StatusPill tone="sky">{user?.role ?? 'ADMIN'}</StatusPill>
            </div>
            <p className="mt-1 text-sm text-slate-400">
              Monitor the simulated match state and trigger a single authorized delivery step.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void loadMatch()}
              disabled={loading}
              className="kb-focus inline-flex items-center gap-1.5 rounded-lg border border-pitch-700 bg-pitch-850 px-3 py-2 text-xs font-semibold text-slate-200 hover:bg-pitch-800 disabled:opacity-50"
            >
              <RefreshIcon className="h-3.5 w-3.5" />
              Refresh Status
            </button>
            <Link
              to="/matches/demo"
              className="kb-focus rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-2 text-xs font-semibold text-emerald-300 hover:bg-emerald-500/25"
            >
              Open Live Match
            </Link>
          </div>
        </div>

        <Card labelledBy="sim-status-heading">
          <SectionHeader
            id="sim-status-heading"
            title="Simulated Match Status"
            subtitle="Read from GET /api/matches (internal lease ownership metadata is never exposed)"
            action={
              match && (
                <StatusPill tone={match.simEnabled === false ? 'amber' : 'emerald'}>
                  {match.simEnabled === false ? 'Auto-Sim Disabled' : 'Auto-Sim Enabled'}
                </StatusPill>
              )
            }
          />

          <div className="mt-4">
            {error ? (
              <ErrorBanner message={error} onRetry={() => void loadMatch()} />
            ) : loading && !match ? (
              <LoadingBlock label="Loading simulator status" rows={3} />
            ) : match ? (
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <div className="kb-card-muted p-3.5">
                  <p className="text-[11px] uppercase tracking-wide text-slate-400">Match ID</p>
                  <p className="mt-1 font-mono text-base font-bold text-white">{match.id}</p>
                </div>
                <div className="kb-card-muted p-3.5">
                  <p className="text-[11px] uppercase tracking-wide text-slate-400">Match Cycle</p>
                  <p className="mt-1 text-base font-bold tabular-nums text-white">
                    #{match.cycleNumber}
                    <span className="ml-1.5 text-xs font-medium text-slate-400">
                      ({match.status})
                    </span>
                  </p>
                </div>
                <div className="kb-card-muted p-3.5">
                  <p className="text-[11px] uppercase tracking-wide text-slate-400">
                    Current Score
                  </p>
                  <p className="mt-1 text-base font-bold tabular-nums text-emerald-300">
                    {inn
                      ? `${inn.battingTeam} ${inn.runs}/${inn.wickets} (${inn.overs})`
                      : 'Pre-match'}
                  </p>
                </div>
                <div className="kb-card-muted p-3.5">
                  <p className="text-[11px] uppercase tracking-wide text-slate-400">Latest Seq</p>
                  <p className="mt-1 font-mono text-base font-bold tabular-nums text-sky-300">
                    #{match.lastSeq}
                  </p>
                </div>
              </div>
            ) : null}
          </div>
        </Card>

        <Card labelledBy="sim-action-heading">
          <SectionHeader
            id="sim-action-heading"
            title="Manual Delivery Step"
            subtitle="Executes POST /api/matches/:id/simulate with { action: 'step' }"
          />

          <div className="mt-4 space-y-4">
            <p className="text-xs leading-relaxed text-slate-400">
              Triggers one authoritative, transactionally persisted delivery using the same
              scoring engine and locking path as the automatic simulator. Only authorized ADMIN
              tokens are accepted by the backend.
            </p>

            <div>
              {!isOnline && (
                <p
                  role="status"
                  aria-live="polite"
                  className="mb-3 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-200"
                >
                  Admin simulation actions require an active connection and are disabled while offline.
                </p>
              )}
              <button
                type="button"
                onClick={() => void handleStep()}
                disabled={!isOnline || !match || stepping}
                className="kb-focus rounded-lg bg-emerald-500 px-4 py-2.5 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {!isOnline
                  ? 'Offline — Disabled'
                  : stepping
                    ? 'Simulating delivery…'
                    : 'Simulate Next Delivery'}
              </button>
            </div>

            {stepError && <ErrorBanner title="Simulation Step Failed" message={stepError} />}

            {stepResult && (
              <div
                role="status"
                aria-live="polite"
                className="kb-card-muted flex items-start gap-3 border-emerald-500/30 bg-emerald-500/5 p-4"
              >
                <DeliveryChip
                  eventCode={stepResult.ball.eventCode}
                  isWicket={stepResult.ball.isWicket}
                />
                <div className="min-w-0 flex-1 text-xs">
                  <p className="font-semibold text-emerald-300">
                    Committed seq #{stepResult.ball.seq} · Cycle #{stepResult.ball.cycleNumber} ·
                    Innings {stepResult.ball.innings}
                  </p>
                  <p className="mt-1 text-sm text-slate-100">{stepResult.ball.description}</p>
                  <p className="mt-1 text-slate-400 tabular-nums">
                    Score after: {stepResult.ball.score.runs}/{stepResult.ball.score.wickets} (
                    {stepResult.ball.score.overs} ov)
                  </p>
                </div>
              </div>
            )}
          </div>
        </Card>
      </div>
    </AppShell>
  );
}
