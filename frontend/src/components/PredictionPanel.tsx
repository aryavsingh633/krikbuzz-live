import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Link } from 'react-router-dom';
import {
  fetchMyPredictionsRequest,
  PREDICTION_BUCKETS,
  PredictionApiError,
  shouldAcceptRequest,
  submitPredictionRequest,
  type MyPredictionsResponse,
  type PredictionBucket,
} from '../api/predictions';
import { useAuth } from '../context/AuthContext';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import {
  classifyPredictionOutcome,
  computeLoadedPredictionStats,
  filterPredictionHistory,
  getNextBucket,
  getPredictionOutcomeLabel,
  type PredictionHistoryFilter,
  type PredictionOutcomeKind,
} from '../lib/prediction-ui';
import { RefreshIcon, TargetIcon } from './Icons';
import {
  Badge,
  Button,
  DataTableContainer,
  EmptyState,
  SkeletonCard,
  StatCard,
  StatusIndicator,
} from './ui';

export interface PredictionPanelProps {
  matchId: string;
  cycleNumber: number;
  refreshVersion: number;
}

const BUCKET_META: Record<PredictionBucket, { label: string; hint: string }> = {
  '0-5': { label: '0–5', hint: 'Quiet over' },
  '6-10': { label: '6–10', hint: 'Steady scoring' },
  '11+': { label: '11+', hint: 'Big over' },
};

const OUTCOME_TONE: Record<PredictionOutcomeKind, 'amber' | 'emerald' | 'prediction' | 'red' | 'slate'> = {
  pending: 'slate',
  correct: 'emerald',
  adjacent: 'prediction',
  incorrect: 'red',
  voided: 'slate',
};

const HISTORY_FILTERS: ReadonlyArray<{ id: PredictionHistoryFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'pending', label: 'Pending' },
  { id: 'correct', label: 'Correct' },
  { id: 'adjacent', label: 'Adjacent' },
  { id: 'incorrect', label: 'Incorrect' },
  { id: 'voided', label: 'Voided' },
];

function getEligibleKey(eligible: MyPredictionsResponse['eligible']): string | null {
  return eligible ? `${eligible.cycleNumber}:${eligible.innings}:${eligible.over}` : null;
}

/**
 * Competitive fan prediction dashboard preserving authoritative server eligibility & locking:
 * - Official scoring rules verified against `predictions.scoring.ts`: Exact 10 / Adjacent 3 / Else 0.
 * - Never shows an unreliable countdown timer; server locks on the first delivery (incl. extras).
 * - Selection is bound to `selectionKey` so an over rollover clears stale picks instead of
 *   silently submitting into a newer over.
 * - Personal stats strictly reflect the *loaded* history slice (up to 10 recent entries) and
 *   exclude pending/voided records from the accuracy denominator.
 */
export function PredictionPanel({ matchId, cycleNumber, refreshVersion }: PredictionPanelProps) {
  const { token, isAuthenticated } = useAuth();
  const isOnline = useOnlineStatus();
  const [data, setData] = useState<MyPredictionsResponse | null>(null);
  const [selectedBucket, setSelectedBucket] = useState<PredictionBucket | null>(null);
  const [selectionKey, setSelectionKey] = useState<string | null>(null);
  const [historyFilter, setHistoryFilter] = useState<PredictionHistoryFilter>('all');
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error' | 'warn'; text: string } | null>(
    null,
  );

  const reqIdRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const submitGenRef = useRef(0);
  const activeAuthRef = useRef<string | null>(token);
  const activeCycleRef = useRef<number>(cycleNumber);
  const lastEligibleKeyRef = useRef<string | null>(null);
  const bucketRefs = useRef<Array<HTMLButtonElement | null>>([]);
  activeAuthRef.current = isAuthenticated ? token : null;
  activeCycleRef.current = cycleNumber;

  const loadState = useCallback(async () => {
    if (!token || !isOnline) {
      setLoading(false);
      return;
    }
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const reqId = reqIdRef.current + 1;
    reqIdRef.current = reqId;
    setLoading(true);
    try {
      const result = await fetchMyPredictionsRequest(matchId, token, undefined, controller.signal);
      if (shouldAcceptRequest(reqId, reqIdRef.current)) {
        const nextEligibleKey = getEligibleKey(result.eligible);
        if (lastEligibleKeyRef.current !== null && nextEligibleKey !== lastEligibleKeyRef.current) {
          submitGenRef.current += 1;
          setSubmitting(false);
          // Clear any unsubmitted selection targeted at the previous over so it cannot leak.
          setSelectedBucket(null);
          setSelectionKey(null);
          setMessage(
            result.eligible
              ? {
                  kind: 'warn',
                  text: `Previous prediction window closed. Review and pick again for Over ${result.eligible.over}.`,
                }
              : {
                  kind: 'warn',
                  text: 'Previous prediction window has closed.',
                },
          );
        }
        lastEligibleKeyRef.current = nextEligibleKey;
        setData(result);
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      if (shouldAcceptRequest(reqId, reqIdRef.current)) {
        setMessage({
          kind: 'error',
          text: err instanceof Error ? err.message : 'Unable to load predictions',
        });
      }
    } finally {
      if (shouldAcceptRequest(reqId, reqIdRef.current)) {
        setLoading(false);
      }
    }
  }, [matchId, token, isOnline]);

  useEffect(() => {
    if (!isAuthenticated || !token) {
      reqIdRef.current += 1;
      submitGenRef.current += 1;
      lastEligibleKeyRef.current = null;
      abortRef.current?.abort();
      setData(null);
      setSelectedBucket(null);
      setSelectionKey(null);
      setMessage(null);
      setSubmitting(false);
      return;
    }
    void loadState();
    return () => {
      abortRef.current?.abort();
    };
  }, [isAuthenticated, token, cycleNumber, refreshVersion, loadState]);

  const currentEligibleKey = data ? getEligibleKey(data.eligible) : null;
  const activeSelection =
    currentEligibleKey !== null && selectionKey === currentEligibleKey ? selectedBucket : null;

  const handleSelectBucket = (bucket: PredictionBucket) => {
    if (!currentEligibleKey) return;
    setSelectedBucket(bucket);
    setSelectionKey(currentEligibleKey);
    if (message?.kind === 'warn') setMessage(null);
  };

  const handleBucketKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const next = getNextBucket(activeSelection, PREDICTION_BUCKETS, event.key);
    if (!next) return;
    event.preventDefault();
    handleSelectBucket(next);
    const nextIdx = PREDICTION_BUCKETS.indexOf(next);
    bucketRefs.current[nextIdx]?.focus();
  };

  const handleSubmit = async () => {
    if (!isOnline || !token || !data?.eligible || !activeSelection || submitting) return;
    const target = data.eligible;
    const targetKey = getEligibleKey(target);
    if (selectionKey !== targetKey) {
      setMessage({
        kind: 'warn',
        text: 'Opportunity changed. Please select a bucket for the current over.',
      });
      return;
    }

    setSubmitting(true);
    setMessage(null);
    const myGen = submitGenRef.current + 1;
    submitGenRef.current = myGen;
    const myToken = token;
    try {
      await submitPredictionRequest(matchId, token, {
        innings: target.innings,
        over: target.over,
        bucket: activeSelection,
        expectedCycleNumber: target.cycleNumber,
      });
      if (
        submitGenRef.current !== myGen ||
        activeAuthRef.current !== myToken ||
        activeCycleRef.current !== target.cycleNumber ||
        lastEligibleKeyRef.current !== targetKey
      ) {
        return;
      }
      setMessage({
        kind: 'ok',
        text: `Locked in "${activeSelection}" runs for Cycle #${target.cycleNumber}, Inn ${target.innings}, Over ${target.over}.`,
      });
      setSelectedBucket(null);
      setSelectionKey(null);
      await loadState();
    } catch (err) {
      if (submitGenRef.current !== myGen || activeAuthRef.current !== myToken) {
        return;
      }
      const text =
        err instanceof PredictionApiError
          ? err.message
          : err instanceof Error
            ? err.message
            : 'Prediction failed';
      setMessage({ kind: 'error', text });
      // Always refresh authoritative eligibility after duplicate/locked/rate-limit conflicts.
      await loadState();
    } finally {
      if (submitGenRef.current === myGen) {
        setSubmitting(false);
      }
    }
  };

  const loadedStats = useMemo(
    () => computeLoadedPredictionStats(data?.predictions ?? []),
    [data?.predictions],
  );
  const filteredHistory = useMemo(
    () => filterPredictionHistory(data?.predictions ?? [], historyFilter),
    [data?.predictions, historyFilter],
  );

  return (
    <section aria-labelledby="prediction-heading" className="space-y-4 sm:space-y-5">
      {/* Header */}
      <div className="kb-card p-5 sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--color-border-subtle)] pb-4">
          <div className="flex items-start gap-3">
            <span
              aria-hidden="true"
              className="mt-0.5 inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-[var(--radius-control)] bg-[var(--color-accent-predict)]/14 text-[var(--color-accent-predict)]"
            >
              <TargetIcon className="h-5 w-5" />
            </span>
            <div>
              <h2 id="prediction-heading" className="kb-heading-page text-lg sm:text-xl">
                Over Predictions
              </h2>
              <p className="mt-0.5 text-xs text-[var(--color-text-secondary)]">
                Pick the total run bucket before the over starts. Server locks on the first delivery.
              </p>
            </div>
          </div>

          {isAuthenticated && (
            <Button
              variant="secondary"
              size="sm"
              loading={loading}
              disabled={!isOnline}
              onClick={() => void loadState()}
            >
              <RefreshIcon className="h-3.5 w-3.5" />
              <span>{isOnline ? 'Refresh' : 'Offline'}</span>
            </Button>
          )}
        </div>

        {!isOnline && (
          <div
            role="status"
            aria-live="polite"
            className="mt-4 rounded-[var(--radius-control)] border border-[var(--color-status-warning)]/35 bg-[var(--color-status-warning)]/10 px-3.5 py-2.5 text-xs text-[var(--color-status-warning-text)]"
          >
            Offline — prediction submissions are disabled and stale windows cannot be submitted.
          </div>
        )}

        {!isAuthenticated ? (
          <div className="kb-card-muted mt-4 flex flex-wrap items-center justify-between gap-4 p-5">
            <div className="max-w-lg">
              <p className="text-sm font-semibold text-[var(--color-text-primary)]">
                Sign in to make over predictions
              </p>
              <p className="mt-1 text-xs leading-relaxed text-[var(--color-text-secondary)]">
                Choose run buckets (0–5, 6–10, or 11+) before each upcoming over begins and earn
                points on the live fan leaderboard.
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Link
                to="/login"
                className="kb-focus inline-flex min-h-11 items-center rounded-[var(--radius-control)] bg-[var(--color-accent-primary)] px-4 py-2 text-xs font-semibold text-[var(--color-text-on-accent)] hover:bg-[var(--color-accent-primary-hover)]"
              >
                Sign in
              </Link>
              <Link
                to="/signup"
                className="kb-focus inline-flex min-h-11 items-center rounded-[var(--radius-control)] border border-[var(--color-border-default)] bg-[var(--color-bg-surface)] px-4 py-2 text-xs font-semibold text-[var(--color-text-primary)] hover:bg-[var(--color-surface-hover)]"
              >
                Create account
              </Link>
            </div>
          </div>
        ) : loading && !data ? (
          <div className="mt-4">
            <SkeletonCard rows={4} />
          </div>
        ) : (
          <div className="mt-5 space-y-5">
            {/* Personal stats strictly scoped to loaded history (up to 10 recent entries) */}
            {data && data.predictions.length > 0 && (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="kb-label">Recent Activity Summary</p>
                  <span className="text-[11px] text-[var(--color-text-secondary)]">
                    Calculated from loaded history ({loadedStats.totalLoaded} most recent)
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  <StatCard
                    label="Recent Points"
                    value={loadedStats.pointsLoaded}
                    accent="prediction"
                    description={`${loadedStats.settled} settled`}
                  />
                  <StatCard
                    label="Exact Hits"
                    value={loadedStats.correct}
                    accent="primary"
                    description="10 pts each"
                  />
                  <StatCard
                    label="Adjacent"
                    value={loadedStats.adjacent}
                    description="3 pts each"
                  />
                  <StatCard
                    label="Accuracy"
                    value={loadedStats.accuracyPct !== null ? `${loadedStats.accuracyPct}%` : '—'}
                    description={
                      loadedStats.settled > 0
                        ? `${loadedStats.correct}/${loadedStats.settled} exact (excl. pending/void)`
                        : 'No settled picks yet'
                    }
                  />
                </div>
              </div>
            )}

            {/* Current prediction opportunity card */}
            <div className="rounded-[var(--radius-card)] border border-[var(--color-accent-predict)]/35 bg-[var(--color-bg-base)]/80 p-4 sm:p-5">
              {!isOnline ? (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-sm text-[var(--color-text-secondary)]">
                    Reconnect to view open prediction opportunities and lock in a pick.
                  </p>
                  <StatusIndicator kind="offline" label="Offline" announce={false} />
                </div>
              ) : data?.eligible ? (
                <div className="space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <p className="kb-label text-[var(--color-accent-predict-text)]">
                        Prediction Opportunity
                      </p>
                      <h3 className="mt-1 font-[var(--font-display)] text-lg font-bold text-[var(--color-text-primary)] tabular-nums">
                        Cycle #{data.eligible.cycleNumber} · Innings {data.eligible.innings} · Over{' '}
                        {data.eligible.over}
                      </h3>
                      <p className="mt-0.5 text-xs text-[var(--color-text-secondary)]">
                        Locks when the over begins (first delivery, including wide or no-ball).
                      </p>
                    </div>
                    <StatusIndicator
                      kind={data.existingForEligible ? 'locked' : 'prediction'}
                      label={data.existingForEligible ? 'Submitted' : 'Open'}
                      announce={false}
                    />
                  </div>

                  {data.existingForEligible ? (
                    <div className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-control)] border border-[var(--color-accent-primary)]/35 bg-[var(--color-accent-primary)]/10 p-3.5 text-sm">
                      <span className="text-[var(--color-text-primary)]">
                        Your pick for Over {data.eligible.over}:{' '}
                        <strong className="font-[var(--font-score)] text-xl tracking-wide text-[var(--color-accent-primary-text)]">
                          {data.existingForEligible.bucket} runs
                        </strong>
                      </span>
                      <Badge
                        tone={OUTCOME_TONE[classifyPredictionOutcome(data.existingForEligible)]}
                      >
                        {getPredictionOutcomeLabel(
                          classifyPredictionOutcome(data.existingForEligible),
                          data.existingForEligible.pointsAwarded,
                        )}
                      </Badge>
                    </div>
                  ) : (
                    <div className="space-y-3.5">
                      <div
                        role="radiogroup"
                        aria-label={`Select run bucket for Over ${data.eligible.over}`}
                        className="grid grid-cols-3 gap-2.5 sm:gap-3"
                      >
                        {PREDICTION_BUCKETS.map((bucket, idx) => {
                          const active = activeSelection === bucket;
                          const meta = BUCKET_META[bucket];
                          return (
                            <button
                              key={bucket}
                              ref={(el) => {
                                bucketRefs.current[idx] = el;
                              }}
                              type="button"
                              role="radio"
                              aria-checked={active}
                              onClick={() => handleSelectBucket(bucket)}
                              onKeyDown={handleBucketKeyDown}
                              className={`kb-focus flex min-h-20 flex-col items-center justify-center rounded-[var(--radius-control)] border px-2 py-3 text-center transition ${
                                active
                                  ? 'border-[var(--color-accent-predict)] bg-[var(--color-accent-predict)]/18 text-[var(--color-accent-predict-text)] ring-1 ring-[var(--color-accent-predict)]/60'
                                  : 'border-[var(--color-border-default)] bg-[var(--color-bg-card)] text-[var(--color-text-primary)] hover:border-[var(--color-accent-predict)]/45 hover:bg-[var(--color-bg-surface)]'
                              }`}
                            >
                              <span className="font-[var(--font-score)] text-2xl font-bold leading-none tabular-nums sm:text-3xl">
                                {meta.label}
                              </span>
                              <span className="mt-1 text-[11px] font-medium text-[var(--color-text-secondary)]">
                                {meta.hint}
                              </span>
                            </button>
                          );
                        })}
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <p className="text-xs text-[var(--color-text-secondary)]">
                          {activeSelection
                            ? `Selected: ${activeSelection} runs for Over ${data.eligible.over}`
                            : 'Select a run bucket to enable submission.'}
                        </p>
                        <button
                          type="button"
                          onClick={() => void handleSubmit()}
                          disabled={!activeSelection || submitting || !isOnline}
                          className="kb-focus inline-flex min-h-11 items-center justify-center rounded-[var(--radius-control)] bg-[var(--color-accent-predict)] px-5 py-2.5 text-sm font-bold text-[var(--color-text-on-accent)] transition hover:bg-[#EAB308] disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {submitting
                            ? 'Submitting…'
                            : activeSelection
                              ? `Lock in ${activeSelection} runs`
                              : 'Submit Prediction'}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="text-sm font-semibold text-[var(--color-text-primary)]">
                      No prediction window open right now
                    </p>
                    <p className="mt-0.5 text-xs text-[var(--color-text-secondary)]">
                      {data?.currentOverLocked
                        ? `Over ${data.currentOver ?? ''} is currently locked in progress.`
                        : 'Next opportunity opens automatically when the next cycle starts.'}
                    </p>
                  </div>
                  <StatusIndicator kind="locked" label="Locked" announce={false} />
                </div>
              )}

              {message && (
                <p
                  role={message.kind === 'error' ? 'alert' : 'status'}
                  aria-live="polite"
                  className={`mt-3 rounded-[var(--radius-control)] border px-3 py-2 text-xs font-medium ${
                    message.kind === 'ok'
                      ? 'border-[var(--color-accent-primary)]/35 bg-[var(--color-accent-primary)]/10 text-[var(--color-accent-primary-text)]'
                      : message.kind === 'warn'
                        ? 'border-[var(--color-status-warning)]/35 bg-[var(--color-status-warning)]/10 text-[var(--color-status-warning-text)]'
                        : 'border-[#D32F2F]/40 bg-[#FDECEC] text-[#B71C1C]'
                  }`}
                >
                  {message.text}
                </p>
              )}
            </div>

            {/* Verified competition scoring rules */}
            <div className="kb-card-muted grid grid-cols-2 gap-3 p-4 text-xs sm:grid-cols-4">
              <div>
                <Badge tone="emerald">Exact match</Badge>
                <p className="mt-1.5 font-[var(--font-score)] text-xl font-bold text-[var(--color-text-primary)]">
                  10 pts
                </p>
              </div>
              <div>
                <Badge tone="prediction">Adjacent bucket</Badge>
                <p className="mt-1.5 font-[var(--font-score)] text-xl font-bold text-[var(--color-text-primary)]">
                  3 pts
                </p>
              </div>
              <div>
                <Badge tone="red">Incorrect</Badge>
                <p className="mt-1.5 font-[var(--font-score)] text-xl font-bold text-[var(--color-text-primary)]">
                  0 pts
                </p>
              </div>
              <div>
                <Badge tone="slate">Voided over</Badge>
                <p className="mt-1.5 font-[var(--font-score)] text-xl font-bold text-[var(--color-text-primary)]">
                  0 pts
                </p>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Prediction history with scoped filters */}
      {isAuthenticated && data && (
        <div className="kb-card p-5 sm:p-6">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--color-border-subtle)] pb-3">
            <div>
              <h3 className="kb-heading-section">Prediction History</h3>
              <p className="text-xs text-[var(--color-text-secondary)]">
                Showing {filteredHistory.length} of {data.predictions.length} loaded recent predictions
              </p>
            </div>
          </div>

          {data.predictions.length === 0 ? (
            <div className="mt-4">
              <EmptyState
                title="No predictions yet"
                description="Submit a pick for an upcoming over to build your prediction history."
              />
            </div>
          ) : (
            <>
              <div
                role="group"
                aria-label="Filter loaded prediction history"
                className="mt-3 flex flex-wrap gap-1.5"
              >
                {HISTORY_FILTERS.map((opt) => {
                  const active = historyFilter === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setHistoryFilter(opt.id)}
                      className={
                        active
                          ? 'kb-focus min-h-9 rounded-[var(--radius-control)] border border-[var(--color-accent-predict)]/60 bg-[var(--color-accent-predict)]/14 px-2.5 py-1 text-xs font-semibold text-[var(--color-accent-predict-text)]'
                          : 'kb-focus min-h-9 rounded-[var(--radius-control)] border border-[var(--color-border-default)] bg-[var(--color-bg-base)] px-2.5 py-1 text-xs font-medium text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)]'
                      }
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>

              {filteredHistory.length === 0 ? (
                <p className="mt-4 text-xs text-[var(--color-text-secondary)]">
                  No loaded predictions match the &ldquo;{historyFilter}&rdquo; filter.
                </p>
              ) : (
                <div className="mt-3">
                  <DataTableContainer>
                    <table className="w-full min-w-[520px] text-left text-xs">
                      <caption className="sr-only">Recent prediction history</caption>
                      <thead>
                        <tr className="border-b border-[var(--color-border-subtle)] text-[11px] uppercase tracking-wider text-[var(--color-text-secondary)]">
                          <th scope="col" className="pb-2 pr-3">Window</th>
                          <th scope="col" className="pb-2 pr-3">Pick</th>
                          <th scope="col" className="pb-2 pr-3">Actual</th>
                          <th scope="col" className="pb-2 text-right">Status &amp; Points</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--color-border-subtle)]/70 tabular-nums">
                        {filteredHistory.map((p) => {
                          const kind = classifyPredictionOutcome(p);
                          return (
                            <tr key={p.id}>
                              <td className="py-2.5 pr-3 font-medium text-[var(--color-text-primary)]">
                                C#{p.cycleNumber} · Inn {p.innings} · Ov {p.over}
                              </td>
                              <td className="py-2.5 pr-3 font-semibold text-[var(--color-accent-predict-text)]">
                                {p.bucket}
                              </td>
                              <td className="py-2.5 pr-3 text-[var(--color-text-secondary)]">
                                {p.actualBucket
                                  ? `${p.actualBucket} (${p.actualRuns ?? 0}r)`
                                  : '—'}
                              </td>
                              <td className="py-2.5 text-right">
                                <Badge tone={OUTCOME_TONE[kind]}>
                                  {getPredictionOutcomeLabel(kind, p.pointsAwarded)}
                                </Badge>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </DataTableContainer>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}
