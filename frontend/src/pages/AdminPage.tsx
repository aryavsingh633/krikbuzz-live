import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  fetchMatchesRequest,
  MatchApiError,
  restartMatchCycleRequest,
  simulateStepRequest,
  type RestartMatchCycleResponse,
  type SimulateStepResponse,
} from '../api/matches';
import { AppShell } from '../components/AppShell';
import { RefreshIcon, ShieldIcon } from '../components/Icons';
import {
  Badge,
  Button,
  Card,
  DeliveryChip,
  ErrorBanner,
  LoadingBlock,
  SectionHeader,
  StatCard,
} from '../components/ui';
import { useAuth } from '../context/AuthContext';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import type { MatchSummary } from '../types/realtime';

/**
 * Protected Administrator Console:
 * - Reads live match metadata from GET /api/matches.
 * - Exposes only the supported manual simulation step action: POST /api/matches/:id/simulate.
 * - Server-side RBAC enforces ADMIN role on every request regardless of UI visibility.
 */
export function AdminPage() {
  const { token, user } = useAuth();
  const isOnline = useOnlineStatus();
  const [matches, setMatches] = useState<MatchSummary[]>([]);
  const [selectedMatchId, setSelectedMatchId] = useState<string>('demo');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [stepping, setStepping] = useState(false);
  const [stepResult, setStepResult] = useState<SimulateStepResponse | null>(null);
  const [stepError, setStepError] = useState<string | null>(null);
  const [restarting, setRestarting] = useState(false);
  const [restartResult, setRestartResult] = useState<RestartMatchCycleResponse | null>(null);
  const loadAbortRef = useRef<AbortController | null>(null);
  const stepAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  const match = matches.find((m) => m.id === selectedMatchId) ?? matches[0] ?? null;

  const loadMatch = useCallback(async () => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const list = await fetchMatchesRequest(undefined, controller.signal);
      if (controller.signal.aborted || !mountedRef.current) return;
      if (list.length === 0) {
        setError('No simulated matches found in the backend.');
        setMatches([]);
      } else {
        setMatches(list);
        setSelectedMatchId((prev) =>
          list.some((m) => m.id === prev) ? prev : (list.find((m) => m.id === 'demo')?.id ?? list[0]!.id),
        );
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

  const handleRestartCycle = async () => {
    if (!isOnline || !token || !match || restarting || match.status !== 'COMPLETED') return;
    setRestarting(true);
    setStepError(null);
    setStepResult(null);
    try {
      const res = await restartMatchCycleRequest(match.id, token);
      if (!mountedRef.current) return;
      setRestartResult(res);
      await loadMatch();
    } catch (err) {
      if (!mountedRef.current) return;
      setStepError(err instanceof Error ? err.message : 'Match restart failed');
    } finally {
      if (mountedRef.current) setRestarting(false);
    }
  };

  const inn = match?.currentInnings ?? null;

  return (
    <AppShell maxWidth="xl">
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <ShieldIcon className="h-5 w-5 text-[var(--color-accent-primary)]" />
              <h1 className="kb-heading-page text-2xl">Admin Console</h1>
              <Badge tone="sky">{user?.role ?? 'ADMIN'}</Badge>
            </div>
            <p className="mt-1 text-sm text-[var(--color-text-secondary)]">
              Monitor the simulated match state and trigger a single authorized delivery step.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" size="sm" loading={loading} onClick={() => void loadMatch()}>
              <RefreshIcon className="h-3.5 w-3.5" />
              <span>Refresh Status</span>
            </Button>
            <Link
              to={`/matches/${encodeURIComponent(match?.id ?? 'demo')}`}
              className="kb-focus inline-flex min-h-8 items-center rounded-[var(--radius-control)] border border-[var(--color-accent-primary)]/40 bg-[var(--color-accent-primary)]/14 px-3 py-1.5 text-xs font-semibold text-[var(--color-accent-primary-text)] hover:bg-[var(--color-accent-primary)]/22"
            >
              Open Live Match
            </Link>
          </div>
        </div>

        {matches.length > 1 && (
          <div
            role="group"
            aria-label="Select simulated match"
            className="flex flex-wrap items-center gap-2 rounded-[var(--radius-control)] border border-[#DDDDDD] bg-white px-3.5 py-2.5 text-xs"
          >
            <span className="font-bold uppercase tracking-wide text-[#555555]">Target Match:</span>
            {matches.map((m) => {
              const selected = m.id === (match?.id ?? selectedMatchId);
              return (
                <button
                  key={m.id}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => {
                    setSelectedMatchId(m.id);
                    setStepResult(null);
                    setRestartResult(null);
                    setStepError(null);
                  }}
                  className={
                    selected
                      ? 'kb-focus rounded-[var(--radius-chip)] bg-[#009270] px-2.5 py-1 font-bold text-white'
                      : 'kb-focus rounded-[var(--radius-chip)] border border-[#CCCCCC] bg-[#F5F5F5] px-2.5 py-1 font-semibold text-[#222222] hover:bg-[#E8E8E8]'
                  }
                >
                  {m.teamA.code} vs {m.teamB.code} ({m.id})
                </button>
              );
            })}
          </div>
        )}

        <Card labelledBy="sim-status-heading">
          <SectionHeader
            id="sim-status-heading"
            title="Simulated Match Status"
            subtitle="Read from GET /api/matches (internal lease ownership metadata is never exposed)"
            action={
              match && (
                <Badge
                  tone={
                    match.status === 'COMPLETED'
                      ? 'slate'
                      : match.simEnabled === false
                        ? 'amber'
                        : 'emerald'
                  }
                >
                  {match.status === 'COMPLETED'
                    ? 'Match Completed'
                    : match.simEnabled === false
                      ? 'Auto-Sim Disabled'
                      : 'Auto-Sim Enabled'}
                </Badge>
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
                <StatCard label="Match ID" value={match.id} />
                <StatCard
                  label="Match Cycle"
                  value={`#${match.cycleNumber}`}
                  description={match.status}
                />
                <StatCard
                  label="Current Score"
                  value={inn ? `${inn.runs}/${inn.wickets}` : '—'}
                  accent="primary"
                  description={inn ? `${inn.battingTeam} (${inn.overs} ov)` : 'Pre-match'}
                />
                <StatCard label="Latest Seq" value={`#${match.lastSeq}`} />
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
            <p className="text-xs leading-relaxed text-[var(--color-text-secondary)]">
              Triggers one authoritative, transactionally persisted delivery using the same
              scoring engine and locking path as the automatic simulator. Only authorized ADMIN
              tokens are accepted by the backend.
            </p>

            <div className="flex flex-wrap items-center gap-3">
              {!isOnline && (
                <p
                  role="status"
                  aria-live="polite"
                  className="mb-3 w-full rounded-[var(--radius-control)] border border-[var(--color-status-warning)]/35 bg-[var(--color-status-warning)]/10 px-3 py-2 text-xs text-[var(--color-status-warning-text)]"
                >
                  Admin simulation actions require an active connection and are disabled while offline.
                </p>
              )}
              <Button
                variant="primary"
                size="lg"
                loading={stepping}
                disabled={!isOnline || !match || match.status === 'COMPLETED'}
                onClick={() => void handleStep()}
              >
                {!isOnline
                  ? 'Offline — Disabled'
                  : match?.status === 'COMPLETED'
                    ? 'Match Completed'
                    : stepping
                      ? 'Simulating delivery…'
                      : 'Simulate Next Delivery'}
              </Button>
              {match?.status === 'COMPLETED' && (
                <Button
                  variant="secondary"
                  size="lg"
                  loading={restarting}
                  disabled={!isOnline}
                  onClick={() => void handleRestartCycle()}
                >
                  {restarting ? 'Starting Cycle…' : 'Start New Cycle'}
                </Button>
              )}
            </div>

            {restartResult && (
              <div
                role="status"
                aria-live="polite"
                className="kb-card-muted border-[#009270]/35 bg-[#E6F4F1] p-4 text-xs text-[#004D3B]"
              >
                <p className="font-bold">
                  Started Cycle #{restartResult.cycleNumber} for {restartResult.matchId} (
                  {restartResult.battingTeamCode} batting first, seq #{restartResult.lastSeq})
                </p>
              </div>
            )}

            {stepError && <ErrorBanner title="Simulation Step Failed" message={stepError} />}

            {stepResult && (
              <div
                role="status"
                aria-live="polite"
                className="kb-card-muted flex items-start gap-3 border-[var(--color-accent-primary)]/35 bg-[var(--color-accent-primary)]/8 p-4"
              >
                <DeliveryChip
                  eventCode={stepResult.ball.eventCode}
                  isWicket={stepResult.ball.isWicket}
                />
                <div className="min-w-0 flex-1 text-xs">
                  <p className="font-semibold text-[var(--color-accent-primary-text)]">
                    Committed seq #{stepResult.ball.seq} · Cycle #{stepResult.ball.cycleNumber} ·
                    Innings {stepResult.ball.innings}
                  </p>
                  <p className="mt-1 text-sm text-[var(--color-text-primary)]">
                    {stepResult.ball.description}
                  </p>
                  <p className="mt-1 text-[var(--color-text-secondary)] tabular-nums">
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
