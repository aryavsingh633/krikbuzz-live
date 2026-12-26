import { useEffect, useMemo, useRef, useState } from 'react';
import {
  calculateChaseProgress,
  formatChaseRequirement,
  formatInningsEndState,
  getRecentCycleInningsBalls,
} from '../lib/match-ui';
import {
  hasScoreChanged,
  shouldTriggerDeliveryFeedback,
  type DeliveryFeedbackKind,
} from '../lib/motion';
import { formatSyncedAt } from '../lib/pwa';
import type { BallEvent, ConnectionStatus, MatchAnalyticsDto, MatchSummary } from '../types/realtime';
import { TeamBadge } from './TeamBadge';
import { Badge, DeliveryChip, ScoreNumber, StatusIndicator } from './ui';

export interface ScoreboardHeaderProps {
  match: MatchSummary;
  status: ConnectionStatus;
  lastAppliedSeq: number;
  replayThroughSeq?: number;
  recentBalls?: ReadonlyArray<BallEvent>;
  analytics?: MatchAnalyticsDto | null;
  isFromCache?: boolean;
  snapshotSyncedAt?: string | null;
  errorMessage: string | null;
  onRetry: () => void;
}

function resolveBattingSide(match: MatchSummary): 'A' | 'B' | null {
  const batting = match.currentInnings?.battingTeam;
  if (!batting) return null;
  const normalized = batting.trim().toLowerCase();
  if (
    normalized === match.teamA.code.toLowerCase() ||
    normalized === match.teamA.name.toLowerCase()
  ) {
    return 'A';
  }
  if (
    normalized === match.teamB.code.toLowerCase() ||
    normalized === match.teamB.name.toLowerCase()
  ) {
    return 'B';
  }
  return null;
}

function ScoreboardStatusBadge({
  match,
  status,
  isFromCache,
}: {
  match: MatchSummary;
  status: ConnectionStatus;
  isFromCache: boolean;
}) {
  if (isFromCache || status === 'offline') {
    return <StatusIndicator kind="offline" label="Cached Snapshot" announce={false} />;
  }
  if (match.status === 'COMPLETED') {
    return <StatusIndicator kind="completed" label="Completed" announce={false} />;
  }
  if (status === 'reconnecting') {
    return <StatusIndicator kind="reconnecting" label="Reconnecting" announce={false} />;
  }
  if (status === 'connecting') {
    return <StatusIndicator kind="pending" label="Connecting" announce={false} />;
  }
  if (status === 'error') {
    return <StatusIndicator kind="error" label="Disconnected" announce={false} />;
  }
  return <StatusIndicator kind="live" label="Live" announce={false} />;
}

/**
 * Full-width broadcast scoreboard powered exclusively by authoritative backend/WS fields.
 * - Uses Barlow Condensed tabular numerals with reserved widths to prevent CLS on updates.
 * - Never calculates run rates with decimal overs; displays server-provided CRR/RRR only.
 * - Announces only rare cycle transitions and connection errors (never every delivery).
 */
export function ScoreboardHeader({
  match,
  status,
  lastAppliedSeq,
  replayThroughSeq = 0,
  recentBalls = [],
  analytics = null,
  isFromCache = false,
  snapshotSyncedAt = null,
  errorMessage,
  onRetry,
}: ScoreboardHeaderProps) {
  const innings = match.currentInnings;
  const matchingAnalytics =
    analytics && analytics.matchId === match.id && analytics.cycleNumber === match.cycleNumber
      ? analytics
      : null;
  const analyticsCurrentInn = matchingAnalytics?.innings.find(
    (i) => i.inningsNumber === innings?.inningsNumber,
  );
  const activePartnership =
    analyticsCurrentInn?.partnerships.find((p) => p.status === 'ACTIVE') ?? null;
  const prevCycleRef = useRef<number>(match.cycleNumber);
  const prevMatchIdRef = useRef<string>(match.id);
  const prevSeqRef = useRef<number | null>(null);
  const prevScoreKeyRef = useRef<string | null>(null);
  const [cycleNotice, setCycleNotice] = useState<string | null>(null);
  const [scorePop, setScorePop] = useState(false);
  const [feedback, setFeedback] = useState<DeliveryFeedbackKind>('none');
  const isStale = isFromCache || status === 'offline';
  const isLiveConnected = !isStale && status === 'live' && match.status === 'LIVE';
  const latestBall = recentBalls[0] ?? null;
  const scoreKey = innings
    ? `${match.id}:${match.cycleNumber}:${innings.inningsNumber}:${innings.runs}/${innings.wickets}`
    : null;

  // Reset animation tracking cleanly when switching matches so remounts never trigger flashes.
  useEffect(() => {
    if (prevMatchIdRef.current !== match.id) {
      prevMatchIdRef.current = match.id;
      prevSeqRef.current = null;
      prevScoreKeyRef.current = null;
      prevCycleRef.current = match.cycleNumber;
      setScorePop(false);
      setFeedback('none');
    }
  }, [match.id, match.cycleNumber]);

  // Subtle score-pop strictly on post-handshake live score changes (never hydration/replay/cached/HTTP refresh).
  useEffect(() => {
    const isReplayBall =
      latestBall === null ||
      latestBall.seq <= replayThroughSeq ||
      match.lastSeq <= replayThroughSeq;
    const changed =
      isLiveConnected && !isReplayBall && hasScoreChanged(prevScoreKeyRef.current, scoreKey);
    prevScoreKeyRef.current = scoreKey;
    if (!changed) return undefined;
    setScorePop(true);
    const t = window.setTimeout(() => setScorePop(false), 300);
    return () => window.clearTimeout(t);
  }, [scoreKey, isLiveConnected, latestBall, match.lastSeq, replayThroughSeq]);

  // Replay-safe delivery feedback (strict single-step advance strictly above replay watermark).
  useEffect(() => {
    const kind = shouldTriggerDeliveryFeedback({
      prevSeq: prevSeqRef.current,
      ball: latestBall,
      currentCycle: match.cycleNumber,
      currentInnings: innings?.inningsNumber,
      isLiveConnected,
      replayThroughSeq,
    });
    if (latestBall) {
      prevSeqRef.current = Math.max(prevSeqRef.current ?? 0, latestBall.seq);
    }
    if (kind === 'none') return undefined;
    setFeedback(kind);
    const ms = kind === 'wicket' ? 520 : 420;
    const t = window.setTimeout(() => setFeedback('none'), ms);
    return () => window.clearTimeout(t);
  }, [latestBall, match.cycleNumber, innings?.inningsNumber, isLiveConnected, replayThroughSeq]);

  useEffect(() => {
    if (prevCycleRef.current !== match.cycleNumber) {
      const prev = prevCycleRef.current;
      prevCycleRef.current = match.cycleNumber;
      setCycleNotice(`Match Cycle #${prev} completed — now playing Cycle #${match.cycleNumber}.`);
      const timer = window.setTimeout(() => setCycleNotice(null), 8_000);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [match.cycleNumber]);

  const battingSide = resolveBattingSide(match);
  const remainingBalls = innings?.remainingLegalBalls ?? null;
  const runsRequired = innings?.runsRequired ?? null;

  const chaseProgress = innings
    ? calculateChaseProgress(innings.runs, innings.target)
    : null;

  const chaseLine = innings
    ? formatChaseRequirement({
        target: innings.target,
        runsRequired,
        remainingLegalBalls: remainingBalls ?? undefined,
        resultSummary: match.resultSummary,
      })
    : null;

  const endStateLabel = innings
    ? formatInningsEndState({
        wickets: innings.wickets,
        maxOvers: match.maxOvers,
        legalBalls: innings.legalBalls,
        target: innings.target,
        runsRequired,
        resultSummary: match.resultSummary,
      })
    : match.resultSummary ?? null;

  const currentBalls = useMemo(
    () =>
      getRecentCycleInningsBalls(
        recentBalls,
        match.cycleNumber,
        innings?.inningsNumber,
        8,
      ),
    [recentBalls, match.cycleNumber, innings?.inningsNumber],
  );

  const feedbackClass =
    feedback === 'wicket'
      ? 'kb-anim-wicket'
      : feedback === 'six'
        ? 'kb-anim-six'
        : feedback === 'four'
          ? 'kb-anim-four'
          : '';

  return (
    <section
      aria-labelledby="scoreboard-title"
      className={`kb-card overflow-hidden p-4 sm:p-6 ${feedbackClass}`}
    >
      {/* Top broadcast meta strip */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-[var(--color-border-subtle)] pb-3.5">
        <div className="flex flex-wrap items-center gap-2">
          <ScoreboardStatusBadge match={match} status={status} isFromCache={isFromCache} />
          {match.isSimulated && <Badge tone="emerald">Simulated</Badge>}
          <Badge tone="slate">T20 · Cycle #{match.cycleNumber}</Badge>
          {innings && <Badge tone="sky">Innings {innings.inningsNumber}</Badge>}
          {innings?.isFreeHit && <Badge tone="prediction">Free Hit</Badge>}
          {isStale && snapshotSyncedAt && (
            <Badge tone="amber">Synced {formatSyncedAt(snapshotSyncedAt)}</Badge>
          )}
        </div>

        <p className="font-mono text-[11px] text-[var(--color-text-secondary)] tabular-nums">
          Seq #{lastAppliedSeq}
        </p>
      </div>

      {/* Match title */}
      <div className="mt-3.5 flex flex-wrap items-baseline justify-between gap-2">
        <div className="min-w-0">
          <h1
            id="scoreboard-title"
            className="font-[var(--font-display)] text-xl font-bold tracking-tight text-[var(--color-text-primary)] sm:text-2xl"
          >
            {match.title}
          </h1>
          <p className="mt-0.5 text-xs text-[var(--color-text-secondary)]">
            {match.teamA.name} ({match.teamA.code}) vs {match.teamB.name} ({match.teamB.code})
          </p>
        </div>
      </div>

      {innings ? (
        <div className="mt-4 grid gap-4 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-center">
          {/* Team rows + chase progress */}
          <div className="min-w-0 space-y-3">
            <div className="grid gap-2.5 sm:grid-cols-2">
              {([
                { team: match.teamA, side: 'A' as const },
                { team: match.teamB, side: 'B' as const },
              ]).map(({ team, side }) => {
                const isBatting = battingSide === side;
                // Only use analytics for the opposing/completed innings — never overwrite active live score.
                const analyticsTeamInn = matchingAnalytics?.innings.find(
                  (i) => i.battingTeam.code.toLowerCase() === team.code.toLowerCase(),
                );
                return (
                  <div
                    key={team.code}
                    className={`flex items-center justify-between gap-3 rounded-[var(--radius-control)] border px-3.5 py-2.5 ${
                      isBatting
                        ? 'border-[var(--color-accent-primary)]/45 bg-[var(--color-bg-base)]'
                        : 'border-[var(--color-border-subtle)] bg-[var(--color-bg-base)]/60'
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <TeamBadge code={team.code} name={team.name} isBatting={isBatting} />
                      <div className="min-w-0">
                        <p className="truncate text-sm font-semibold text-[var(--color-text-primary)]">
                          {team.name}
                        </p>
                        <p
                          className={`text-[11px] font-semibold uppercase tracking-wider ${
                            isBatting
                              ? 'text-[var(--color-accent-primary-text)]'
                              : 'text-[var(--color-text-secondary)]'
                          }`}
                        >
                          {team.code} ·{' '}
                          {isBatting
                            ? 'Batting'
                            : analyticsTeamInn
                              ? `Inn ${analyticsTeamInn.inningsNumber} Done`
                              : 'Yet to bat'}
                        </p>
                      </div>
                    </div>

                    {isBatting ? (
                      <div className="shrink-0 text-right lg:hidden">
                        <ScoreNumber
                          value={`${innings.runs}/${innings.wickets}`}
                          variant="compact"
                          className="text-[var(--color-text-primary)]"
                        />
                        <p className="text-[11px] text-[var(--color-text-secondary)] tabular-nums">
                          {innings.overs}/{match.maxOvers}.0 ov
                        </p>
                      </div>
                    ) : analyticsTeamInn ? (
                      <div className="shrink-0 text-right">
                        <p className="font-[var(--font-score)] text-xl font-semibold text-[var(--color-text-primary)] tabular-nums">
                          {analyticsTeamInn.summary.runs}/{analyticsTeamInn.summary.wickets}
                        </p>
                        <p className="text-[11px] text-[var(--color-text-secondary)] tabular-nums">
                          {analyticsTeamInn.summary.overs} ov
                        </p>
                      </div>
                    ) : (
                      <span className="shrink-0 text-[11px] font-medium text-[var(--color-text-secondary)]">
                        Yet to bat
                      </span>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Key authoritative metrics strip */}
            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
              <div className="kb-card-muted px-3 py-2.5">
                <p className="kb-label">Current RR</p>
                <p className="mt-1 font-[var(--font-score)] text-2xl font-semibold text-[var(--color-accent-primary-text)] tabular-nums">
                  {innings.runRate !== null ? innings.runRate.toFixed(2) : '—'}
                </p>
                <p className="text-[11px] text-[var(--color-text-secondary)] tabular-nums">
                  {innings.legalBalls} legal balls
                </p>
              </div>

              {innings.target !== null ? (
                <>
                  <div className="kb-card-muted px-3 py-2.5">
                    <p className="kb-label">Required RR</p>
                    <p className="mt-1 font-[var(--font-score)] text-2xl font-semibold text-[var(--color-accent-predict-text)] tabular-nums">
                      {innings.requiredRunRate !== null ? innings.requiredRunRate.toFixed(2) : '—'}
                    </p>
                    <p className="text-[11px] text-[var(--color-text-secondary)] tabular-nums">
                      Target {innings.target}
                    </p>
                  </div>

                  <div className="kb-card-muted px-3 py-2.5">
                    <p className="kb-label">Runs Needed</p>
                    <p className="mt-1 font-[var(--font-score)] text-2xl font-semibold text-[var(--color-text-primary)] tabular-nums">
                      {runsRequired !== null ? Math.max(0, runsRequired) : '—'}
                    </p>
                    <p className="text-[11px] text-[var(--color-text-secondary)] tabular-nums">
                      {runsRequired === 0 ? 'Target achieved' : 'To win'}
                    </p>
                  </div>

                  <div className="kb-card-muted px-3 py-2.5">
                    <p className="kb-label">Balls Left</p>
                    <p className="mt-1 font-[var(--font-score)] text-2xl font-semibold text-[var(--color-text-primary)] tabular-nums">
                      {remainingBalls !== null ? remainingBalls : '—'}
                    </p>
                    <p className="text-[11px] text-[var(--color-text-secondary)] tabular-nums">
                      legal deliveries
                    </p>
                  </div>
                </>
              ) : (
                <>
                  <div className="kb-card-muted px-3 py-2.5">
                    <p className="kb-label">Overs</p>
                    <p className="mt-1 font-[var(--font-score)] text-2xl font-semibold text-[var(--color-text-primary)] tabular-nums">
                      {innings.overs}
                    </p>
                    <p className="text-[11px] text-[var(--color-text-secondary)] tabular-nums">
                      of {match.maxOvers}.0 ov
                    </p>
                  </div>

                  <div className="kb-card-muted px-3 py-2.5">
                    <p className="kb-label">Balls Left</p>
                    <p className="mt-1 font-[var(--font-score)] text-2xl font-semibold text-[var(--color-text-primary)] tabular-nums">
                      {remainingBalls !== null ? remainingBalls : '—'}
                    </p>
                    <p className="text-[11px] text-[var(--color-text-secondary)] tabular-nums">
                      of {match.maxOvers * 6} legal
                    </p>
                  </div>

                  <div className="kb-card-muted px-3 py-2.5">
                    <p className="kb-label">Wickets</p>
                    <p className="mt-1 font-[var(--font-score)] text-2xl font-semibold text-[var(--color-text-primary)] tabular-nums">
                      {innings.wickets}/10
                    </p>
                    <p className="text-[11px] text-[var(--color-text-secondary)] tabular-nums">
                      {Math.max(0, 10 - innings.wickets)} in hand
                    </p>
                  </div>
                </>
              )}
            </div>

            {/* Active partnership when available from matched-cycle analytics */}
            {activePartnership && (
              <div className="kb-card-muted flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 text-xs">
                <span className="text-[var(--color-text-secondary)]">
                  <strong className="font-semibold text-[var(--color-text-primary)]">
                    Current Partnership:
                  </strong>{' '}
                  {activePartnership.batterA.name} &amp; {activePartnership.batterB.name}
                </span>
                <span className="font-mono font-semibold text-[var(--color-accent-primary-text)] tabular-nums">
                  {activePartnership.runs} ({activePartnership.legalBalls}b)
                </span>
              </div>
            )}

            {/* Active chase progress indicator (explicitly NOT win probability) */}
            {chaseProgress !== null && innings.target !== null && (
              <div className="kb-card-muted px-3.5 py-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-semibold text-[var(--color-text-primary)]">
                    Chase Progress
                    {chaseLine ? (
                      <span className="ml-2 font-medium text-[var(--color-accent-predict-text)] tabular-nums">
                        {chaseLine}
                      </span>
                    ) : null}
                  </span>
                  <span className="font-mono text-[11px] text-[var(--color-text-secondary)] tabular-nums">
                    {innings.runs} / {innings.target} ({chaseProgress}%)
                  </span>
                </div>
                <div
                  role="progressbar"
                  aria-label="Chase progress toward target"
                  aria-valuemin={0}
                  aria-valuemax={innings.target}
                  aria-valuenow={Math.min(innings.runs, innings.target)}
                  className="mt-2 h-2 w-full overflow-hidden rounded-full bg-[var(--color-bg-surface)]"
                >
                  <div
                    className="h-full rounded-full bg-[var(--color-accent-primary)] transition-[width] duration-200"
                    style={{ width: `${chaseProgress}%` }}
                  />
                </div>
              </div>
            )}
          </div>

          {/* Desktop hero broadcast score column */}
          <div className="hidden lg:flex lg:min-w-56 lg:flex-col lg:items-end lg:border-l lg:border-[var(--color-border-subtle)] lg:pl-6 lg:text-right">
            <p className="kb-label text-[var(--color-accent-primary-text)]">
              {innings.battingTeam} Batting
            </p>
            <ScoreNumber
              value={`${innings.runs}/${innings.wickets}`}
              variant="broadcast"
              className={`mt-1.5 text-[var(--color-text-primary)] ${scorePop ? 'kb-anim-score-pop' : ''}`}
            />
            <p className="mt-1.5 text-sm font-medium text-[var(--color-text-secondary)] tabular-nums">
              {innings.overs} <span className="text-xs">/ {match.maxOvers}.0 ov</span>
            </p>
          </div>
        </div>
      ) : (
        <p className="kb-card-muted mt-4 px-4 py-3 text-sm text-[var(--color-text-secondary)]">
          Waiting for the first innings to begin…
        </p>
      )}

      {/* Recent deliveries strip scoped strictly to the active cycle & innings */}
      {currentBalls.length > 0 && (
        <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-[var(--color-border-subtle)] pt-3.5">
          <span className="kb-label mr-1 shrink-0">Recent</span>
          <div
            aria-label="Recent deliveries in current innings"
            className="kb-scrollbar-subtle flex items-center gap-1.5 overflow-x-auto pb-0.5"
          >
            {currentBalls.map((ball) => (
              <DeliveryChip
                key={ball.seq}
                eventCode={ball.eventCode}
                isWicket={ball.isWicket}
                size="sm"
              />
            ))}
          </div>
        </div>
      )}

      {/* End-of-match / all-out / tie summary */}
      {endStateLabel && (
        <p
          role="status"
          aria-live="polite"
          className="mt-3.5 rounded-[var(--radius-control)] border border-[var(--color-accent-primary)]/35 bg-[var(--color-accent-primary)]/10 px-3.5 py-2 text-xs font-semibold text-[var(--color-accent-primary-text)]"
        >
          {endStateLabel}
        </p>
      )}

      {cycleNotice && (
        <p
          role="status"
          aria-live="polite"
          className="mt-3 rounded-[var(--radius-control)] border border-[var(--color-status-info)]/35 bg-[var(--color-status-info)]/10 px-3.5 py-2 text-xs font-medium text-[#7DD3FC]"
        >
          {cycleNotice}
        </p>
      )}

      {errorMessage && (
        <div
          role="status"
          aria-live="polite"
          className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--color-status-warning)]/35 bg-[var(--color-status-warning)]/10 px-3.5 py-2 text-xs text-[var(--color-status-warning-text)]"
        >
          <span>{errorMessage}</span>
          <button
            type="button"
            onClick={onRetry}
            className="kb-focus shrink-0 font-semibold underline hover:text-[var(--color-text-primary)]"
          >
            Reconnect
          </button>
        </div>
      )}
    </section>
  );
}
