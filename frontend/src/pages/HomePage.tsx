import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { fetchMatchesRequest } from '../api/matches';
import { AppShell } from '../components/AppShell';
import { ChevronRightIcon, RefreshIcon } from '../components/Icons';
import { EmptyState, ErrorBanner, LoadingBlock, StatusPill } from '../components/ui';
import { checkBackendHealth } from '../lib/health';
import type { MatchSummary } from '../types/realtime';

type MatchesState =
  | { status: 'loading' }
  | { status: 'loaded'; matches: MatchSummary[] }
  | { status: 'error'; message: string };

type HealthState =
  | { status: 'loading' }
  | { status: 'connected'; message: string }
  | { status: 'error'; message: string };

function MatchCard({ match }: { match: MatchSummary }) {
  const inn = match.currentInnings;
  const isLive = match.status === 'LIVE';
  return (
    <Link
      to={`/matches/${encodeURIComponent(match.id)}`}
      className="kb-focus kb-card group flex flex-col justify-between p-5 transition hover:border-emerald-500/50 hover:bg-pitch-850/95"
    >
      <div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {isLive ? (
              <StatusPill tone="red">
                <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-red-400 animate-pulse" />
                LIVE
              </StatusPill>
            ) : (
              <StatusPill tone="slate">COMPLETED</StatusPill>
            )}
            {match.isSimulated && <StatusPill tone="emerald">Simulated</StatusPill>}
          </div>
          <span className="font-mono text-xs text-slate-400">
            T20 · Cycle #{match.cycleNumber}
          </span>
        </div>

        <h3 className="mt-3 text-lg font-bold text-white transition group-hover:text-emerald-300">
          {match.title}
        </h3>
        <p className="mt-0.5 text-xs text-slate-400">
          {match.teamA.name} vs {match.teamB.name}
        </p>

        {inn ? (
          <div className="kb-card-muted mt-4 flex items-center justify-between gap-3 px-4 py-3">
            <div className="min-w-0">
              <p className="text-xs font-medium uppercase tracking-wide text-slate-400">
                Innings {inn.inningsNumber} · {inn.battingTeam}
              </p>
              <p className="mt-0.5 text-2xl font-bold tabular-nums text-white">
                {inn.runs}/{inn.wickets}
                <span className="ml-2 text-sm font-medium text-slate-300">
                  ({inn.overs}/{match.maxOvers}.0 ov)
                </span>
              </p>
            </div>
            <div className="shrink-0 text-right text-xs">
              <p className="text-slate-400">CRR</p>
              <p className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-emerald-300">
                {inn.runRate !== null ? inn.runRate.toFixed(2) : '—'}
              </p>
            </div>
          </div>
        ) : (
          <p className="kb-card-muted mt-4 px-4 py-3 text-xs text-slate-400">
            Match initialized — waiting for first delivery.
          </p>
        )}

        {match.resultSummary && (
          <p className="mt-3 text-xs font-medium text-emerald-300">{match.resultSummary}</p>
        )}
      </div>

      <div className="mt-4 flex items-center justify-between border-t border-pitch-800/80 pt-3 text-xs font-semibold text-emerald-400">
        <span>Open Match Centre</span>
        <ChevronRightIcon className="h-4 w-4 transition group-hover:translate-x-0.5" />
      </div>
    </Link>
  );
}

export function HomePage() {
  const [matchesState, setMatchesState] = useState<MatchesState>({ status: 'loading' });
  const [health, setHealth] = useState<HealthState>({ status: 'loading' });
  const matchesAbortRef = useRef<AbortController | null>(null);
  const healthAbortRef = useRef<AbortController | null>(null);

  const loadMatches = useCallback(async () => {
    matchesAbortRef.current?.abort();
    const controller = new AbortController();
    matchesAbortRef.current = controller;
    setMatchesState({ status: 'loading' });
    try {
      const matches = await fetchMatchesRequest(undefined, controller.signal);
      if (controller.signal.aborted) return;
      setMatchesState({ status: 'loaded', matches });
    } catch (err) {
      if (controller.signal.aborted) return;
      setMatchesState({
        status: 'error',
        message: err instanceof Error ? err.message : 'Unable to load live matches',
      });
    }
  }, []);

  const verifyHealth = useCallback(async () => {
    healthAbortRef.current?.abort();
    const controller = new AbortController();
    healthAbortRef.current = controller;
    setHealth({ status: 'loading' });
    try {
      const result = await checkBackendHealth(fetch, controller.signal);
      if (controller.signal.aborted) return;
      setHealth(
        result.connected
          ? { status: 'connected', message: result.message }
          : { status: 'error', message: result.message },
      );
    } catch (err) {
      if (controller.signal.aborted) return;
      setHealth({
        status: 'error',
        message: err instanceof Error ? err.message : 'Unable to reach backend API',
      });
    }
  }, []);

  useEffect(() => {
    void loadMatches();
    void verifyHealth();
    return () => {
      matchesAbortRef.current?.abort();
      healthAbortRef.current?.abort();
    };
  }, [loadMatches, verifyHealth]);

  return (
    <AppShell>
      <section className="kb-card mb-6 p-6 sm:p-8">
        <div className="flex flex-wrap items-center gap-2">
          <StatusPill tone="red">
            <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-red-400 animate-pulse" />
            REAL-TIME CRICKET
          </StatusPill>
          <StatusPill tone="emerald">Simulated Demo Data</StatusPill>
        </div>

        <h1 className="mt-4 max-w-2xl text-3xl font-extrabold tracking-tight text-white sm:text-4xl">
          Every delivery, live scorecard, fan prediction &amp; AI insight in one match centre.
        </h1>

        <p className="mt-3 max-w-2xl text-sm leading-relaxed text-slate-300 sm:text-base">
          Follow ball-by-ball updates over native WebSockets, inspect authoritative batting and
          bowling scorecards, predict upcoming overs, join moderated fan chat, and ask grounded
          questions backed directly by PostgreSQL statistics.
        </p>

        <div className="mt-6 flex flex-wrap items-center gap-3">
          <Link
            to="/matches/demo"
            className="kb-focus inline-flex items-center gap-2 rounded-lg bg-emerald-500 px-4 py-2.5 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400"
          >
            <span>Open Demo Match Centre</span>
            <ChevronRightIcon className="h-4 w-4" />
          </Link>
          <button
            type="button"
            onClick={() => {
              void loadMatches();
              void verifyHealth();
            }}
            className="kb-focus inline-flex items-center gap-1.5 rounded-lg border border-pitch-700 bg-pitch-850 px-3.5 py-2.5 text-sm font-medium text-slate-200 transition hover:bg-pitch-800"
          >
            <RefreshIcon className="h-4 w-4" />
            <span>Refresh Matches</span>
          </button>
        </div>
      </section>

      <section aria-labelledby="live-matches-heading" className="space-y-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <h2 id="live-matches-heading" className="text-lg font-bold text-white">
              Live Matches
            </h2>
            <p className="text-xs text-slate-400">
              Loaded directly from <code className="font-mono text-slate-300">GET /api/matches</code>
            </p>
          </div>
          <p className="text-xs text-slate-400">
            All demo match scores are simulated and not real international fixtures.
          </p>
        </div>

        {matchesState.status === 'loading' ? (
          <div className="grid gap-4 md:grid-cols-2">
            <div className="kb-card p-5">
              <LoadingBlock label="Loading live matches" rows={4} />
            </div>
          </div>
        ) : matchesState.status === 'error' ? (
          <ErrorBanner
            title="Unable to load matches"
            message={matchesState.message}
            onRetry={() => void loadMatches()}
          />
        ) : matchesState.matches.length === 0 ? (
          <EmptyState
            title="No active matches"
            description="The backend returned zero matches. Start or initialize the demo simulator and refresh."
            action={
              <button
                type="button"
                onClick={() => void loadMatches()}
                className="kb-focus rounded-lg bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400"
              >
                Check again
              </button>
            }
          />
        ) : (
          <div className="grid gap-4 md:grid-cols-2">
            {matchesState.matches.map((match) => (
              <MatchCard key={match.id} match={match} />
            ))}
          </div>
        )}
      </section>

      <section
        aria-labelledby="api-health-heading"
        className="kb-card-muted mt-8 flex flex-wrap items-center justify-between gap-3 px-4 py-3"
      >
        <div className="flex items-center gap-2 text-xs">
          <span
            aria-hidden="true"
            className={
              health.status === 'connected'
                ? 'h-2 w-2 rounded-full bg-emerald-400'
                : health.status === 'loading'
                  ? 'h-2 w-2 animate-pulse rounded-full bg-amber-400'
                  : 'h-2 w-2 rounded-full bg-red-500'
            }
          />
          <h2 id="api-health-heading" className="font-semibold text-slate-300">
            API Status:
          </h2>
          <span
            role="status"
            aria-live="polite"
            className={
              health.status === 'connected'
                ? 'text-emerald-300'
                : health.status === 'loading'
                  ? 'text-amber-200'
                  : 'text-red-300'
            }
          >
            {health.status === 'loading' ? 'Checking GET /api/health…' : health.message}
          </span>
        </div>
        <button
          type="button"
          onClick={() => void verifyHealth()}
          disabled={health.status === 'loading'}
          className="kb-focus rounded-md border border-pitch-700 bg-pitch-850 px-2.5 py-1 text-xs font-medium text-slate-200 transition hover:bg-pitch-800 disabled:opacity-50"
        >
          Check
        </button>
      </section>
    </AppShell>
  );
}
