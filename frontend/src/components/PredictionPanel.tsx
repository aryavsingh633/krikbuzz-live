import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  fetchMyPredictionsRequest,
  formatPointsLabel,
  PREDICTION_BUCKETS,
  PredictionApiError,
  shouldAcceptRequest,
  submitPredictionRequest,
  type MyPredictionsResponse,
  type PredictionBucket,
} from '../api/predictions';
import { useAuth } from '../context/AuthContext';
import { useOnlineStatus } from '../hooks/useOnlineStatus';

export interface PredictionPanelProps {
  matchId: string;
  cycleNumber: number;
  refreshVersion: number;
}

function getEligibleKey(eligible: MyPredictionsResponse['eligible']): string | null {
  return eligible ? `${eligible.cycleNumber}:${eligible.innings}:${eligible.over}` : null;
}

/**
 * Authenticated fan prediction panel:
 * - Reads authoritative eligibility & existing prediction from GET /api/matches/:id/predictions/me.
 * - Automatically refreshes whenever `refreshVersion` bumps (over start incl. wide/no-ball,
 *   over completion, innings/cycle transition, or WS reconnect) — no manual refresh or polling.
 * - Clears previous window's confirmation banner when the eligible over advances.
 * - Submits optional `expectedCycleNumber` so stale tabs cannot predict into a newer cycle.
 * - Uses request generation guards to discard stale responses after cycle/auth changes or unmount.
 */
export function PredictionPanel({ matchId, cycleNumber, refreshVersion }: PredictionPanelProps) {
  const { token, isAuthenticated } = useAuth();
  const isOnline = useOnlineStatus();
  const [data, setData] = useState<MyPredictionsResponse | null>(null);
  const [selectedBucket, setSelectedBucket] = useState<PredictionBucket>('6-10');
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  const reqIdRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const submitGenRef = useRef(0);
  const activeAuthRef = useRef<string | null>(token);
  const activeCycleRef = useRef<number>(cycleNumber);
  const lastEligibleKeyRef = useRef<string | null>(null);
  activeAuthRef.current = isAuthenticated ? token : null;
  activeCycleRef.current = cycleNumber;

  const loadState = useCallback(async () => {
    if (!token) return;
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
        // When the eligible window advances (e.g. Over 2 -> Over 3), reset the prior window's
        // confirmation banner & in-flight submit guard so the new window renders fresh & open.
        if (lastEligibleKeyRef.current !== null && nextEligibleKey !== lastEligibleKeyRef.current) {
          submitGenRef.current += 1;
          setSubmitting(false);
          setMessage((prev) => (prev?.kind === 'ok' ? null : prev));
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
  }, [matchId, token]);

  useEffect(() => {
    if (!isAuthenticated || !token) {
      // Logout / auth change immediately invalidates any in-flight private requests & state.
      reqIdRef.current += 1;
      submitGenRef.current += 1;
      lastEligibleKeyRef.current = null;
      abortRef.current?.abort();
      setData(null);
      setMessage(null);
      setSubmitting(false);
      return;
    }
    void loadState();
    return () => {
      abortRef.current?.abort();
    };
  }, [isAuthenticated, token, cycleNumber, refreshVersion, loadState]);

  const handleSubmit = async () => {
    if (!isOnline || !token || !data?.eligible || submitting) return;
    setSubmitting(true);
    setMessage(null);
    const target = data.eligible;
    const myGen = submitGenRef.current + 1;
    submitGenRef.current = myGen;
    const myToken = token;
    try {
      await submitPredictionRequest(matchId, token, {
        innings: target.innings,
        over: target.over,
        bucket: selectedBucket,
        expectedCycleNumber: target.cycleNumber,
      });
      if (
        submitGenRef.current !== myGen ||
        activeAuthRef.current !== myToken ||
        activeCycleRef.current !== target.cycleNumber ||
        lastEligibleKeyRef.current !== getEligibleKey(target)
      ) {
        return;
      }
      setMessage({
        kind: 'ok',
        text: `Locked in "${selectedBucket}" for Cycle #${target.cycleNumber}, Inn ${target.innings}, Over ${target.over}.`,
      });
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
      // Always refresh authoritative eligibility after duplicate/locked/stale conflicts.
      await loadState();
    } finally {
      if (submitGenRef.current === myGen) {
        setSubmitting(false);
      }
    }
  };

  return (
    <section
      aria-labelledby="prediction-heading"
      className="kb-card p-5 sm:p-6"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-pitch-800/90 pb-3">
        <div>
          <h2 id="prediction-heading" className="text-sm font-semibold tracking-wide text-slate-100">
            Predict Upcoming Over
          </h2>
          <p className="mt-0.5 text-xs text-slate-400">
            Locks automatically when the first delivery (including wide/no-ball) is bowled
          </p>
        </div>
        <span className="rounded-full border border-pitch-700 bg-pitch-950 px-2.5 py-1 text-[11px] font-medium text-slate-300">
          Exact: 10 pts · Adjacent: 3 pts · Else: 0 pts
        </span>
      </div>

      {!isOnline && (
        <p
          role="status"
          aria-live="polite"
          className="mt-3 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-200"
        >
          Predictions require an active connection and are disabled while offline.
        </p>
      )}

      {!isAuthenticated ? (
        <div className="kb-card-muted mt-4 flex flex-wrap items-center justify-between gap-3 p-4">
          <p className="text-sm text-slate-300">
            Sign in to predict total runs in the upcoming over and climb the leaderboard.
          </p>
          <Link
            to="/login"
            className="kb-focus rounded-lg bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400"
          >
            Sign in
          </Link>
        </div>
      ) : loading && !data ? (
        <p className="mt-4 text-sm text-slate-400">Loading prediction eligibility…</p>
      ) : (
        <div className="mt-4 space-y-4">
          {data?.eligible ? (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-300">
                <span>
                  Target:{' '}
                  <strong className="text-white">
                    Cycle #{data.eligible.cycleNumber} · Innings {data.eligible.innings} · Over{' '}
                    {data.eligible.over}
                  </strong>
                </span>
                <span className="rounded-full border border-emerald-500/35 bg-emerald-500/15 px-2.5 py-0.5 font-semibold text-emerald-300">
                  {data.existingForEligible ? 'Submitted' : 'Open'}
                </span>
              </div>

              {data.existingForEligible ? (
                <p className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-3 text-sm text-emerald-200">
                  Your pick for Over {data.eligible.over}:{' '}
                  <strong>{data.existingForEligible.bucket}</strong> runs (
                  {formatPointsLabel(
                    data.existingForEligible.status,
                    data.existingForEligible.pointsAwarded,
                  )}
                  )
                </p>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  {PREDICTION_BUCKETS.map((bucket) => {
                    const active = selectedBucket === bucket;
                    return (
                      <button
                        key={bucket}
                        type="button"
                        onClick={() => setSelectedBucket(bucket)}
                        aria-pressed={active}
                        className={
                          active
                            ? 'kb-focus rounded-lg border border-emerald-400 bg-emerald-500/20 px-4 py-2.5 text-sm font-semibold text-emerald-200'
                            : 'kb-focus rounded-lg border border-pitch-700 bg-pitch-850 px-4 py-2.5 text-sm font-medium text-slate-200 hover:bg-pitch-800'
                        }
                      >
                        {bucket} runs
                      </button>
                    );
                  })}
                  <button
                    type="button"
                    onClick={() => void handleSubmit()}
                    disabled={submitting || !isOnline}
                    className="kb-focus ml-auto rounded-lg bg-emerald-500 px-4 py-2.5 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {!isOnline
                      ? 'Offline — Disabled'
                      : submitting
                        ? 'Submitting…'
                        : 'Submit Prediction'}
                  </button>
                </div>
              )}
            </div>
          ) : (
            <p className="kb-card-muted p-3 text-sm text-slate-400">
              No upcoming over is currently open in this cycle. Next cycle opens automatically.
            </p>
          )}

          {message && (
            <p
              role="status"
              aria-live="polite"
              className={
                message.kind === 'ok' ? 'text-xs text-emerald-300' : 'text-xs text-red-300'
              }
            >
              {message.text}
            </p>
          )}

          {data && data.predictions.length > 0 && (
            <div>
              <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                Your Recent Predictions
              </h3>
              <ul className="mt-2 divide-y divide-pitch-800/80 text-xs">
                {data.predictions.slice(0, 8).map((p) => (
                  <li key={p.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                    <span className="text-slate-300 tabular-nums">
                      C#{p.cycleNumber} · Inn {p.innings} · Over {p.over} — picked{' '}
                      <strong className="text-white">{p.bucket}</strong>
                      {p.actualBucket ? ` (actual ${p.actualBucket}, ${p.actualRuns ?? 0}r)` : ''}
                    </span>
                    <span
                      className={
                        p.status === 'SETTLED' && (p.pointsAwarded ?? 0) > 0
                          ? 'font-semibold text-emerald-300'
                          : 'text-slate-400'
                      }
                    >
                      {formatPointsLabel(p.status, p.pointsAwarded)}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
