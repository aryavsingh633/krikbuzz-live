import { useEffect, useState, useSyncExternalStore } from 'react';
import { Link } from 'react-router-dom';
import type { LeaderboardEntry } from '../api/predictions';
import { useScrollReveal } from '../hooks/useScrollReveal';
import {
  getPwaInstallSnapshot,
  getServerPwaInstallSnapshot,
  subscribePwaInstall,
} from '../lib/pwa-install';
import type {
  BallEvent,
  InningsSummaryApiResponse,
  MatchAnalyticsDto,
  MatchScorecard,
  MatchSummary,
  ScorecardBatter,
  ScorecardBowler,
} from '../types/realtime';
import { ArrowUpIcon, ChevronRightIcon, SparklesIcon, TargetIcon, TrophyIcon } from './Icons';
import { InstallAppButton } from './InstallAppButton';
import { Badge, DeliveryChip, Skeleton } from './ui';

export interface SectionAsyncState<T> {
  status: 'idle' | 'loading' | 'loaded' | 'error';
  data: T | null;
  error: string | null;
}

/** Pure selector: leading batter across active/latest innings (runs desc, balls asc). */
export function pickTopBatter(
  scorecard: MatchScorecard | null,
): { batter: ScorecardBatter; teamCode: string; inningsNumber: number } | null {
  if (!scorecard || scorecard.innings.length === 0) return null;
  let best: { batter: ScorecardBatter; teamCode: string; inningsNumber: number } | null = null;
  for (const inn of scorecard.innings) {
    for (const b of inn.batting) {
      if (
        !best ||
        b.runs > best.batter.runs ||
        (b.runs === best.batter.runs && b.balls < best.batter.balls)
      ) {
        best = { batter: b, teamCode: inn.battingTeam.code, inningsNumber: inn.inningsNumber };
      }
    }
  }
  return best;
}

/** Pure selector: leading bowler across innings (wickets desc, runsConceded asc, legalBalls desc). */
export function pickTopBowler(
  scorecard: MatchScorecard | null,
): { bowler: ScorecardBowler; teamCode: string; inningsNumber: number } | null {
  if (!scorecard || scorecard.innings.length === 0) return null;
  let best: { bowler: ScorecardBowler; teamCode: string; inningsNumber: number } | null = null;
  for (const inn of scorecard.innings) {
    for (const bw of inn.bowling) {
      if (
        !best ||
        bw.wickets > best.bowler.wickets ||
        (bw.wickets === best.bowler.wickets && bw.runsConceded < best.bowler.runsConceded) ||
        (bw.wickets === best.bowler.wickets &&
          bw.runsConceded === best.bowler.runsConceded &&
          bw.legalBalls > best.bowler.legalBalls)
      ) {
        best = { bowler: bw, teamCode: inn.bowlingTeam.code, inningsNumber: inn.inningsNumber };
      }
    }
  }
  return best;
}

/** Pure helper describing the next upcoming prediction window from match state (never fabricates lock state). */
export function getNextPredictionWindowLabel(match: MatchSummary | null): {
  headline: string;
  subline: string;
} {
  const inn = match?.currentInnings;
  if (!match || !inn) {
    return {
      headline: 'Next over predictions',
      subline: 'Pick run buckets (0-5, 6-10, 11+) once the match starts.',
    };
  }
  if (match.status === 'COMPLETED') {
    return {
      headline: 'Next match cycle',
      subline: 'Current cycle completed — predictions open when the next cycle begins.',
    };
  }
  const currentOverNumber = Math.floor(inn.legalBalls / 6) + 1;
  const nextOverNumber = Math.min(match.maxOvers, currentOverNumber + 1);
  if (currentOverNumber >= match.maxOvers) {
    return {
      headline: 'Final over in progress',
      subline: `Over ${match.maxOvers} is underway. Next window opens in the upcoming innings or cycle.`,
    };
  }
  return {
    headline: `Upcoming: Innings ${inn.inningsNumber}, Over ${nextOverNumber}`,
    subline: 'Open the Predictions tab to submit your pick before the first ball of the over.',
  };
}

function SectionHeading({
  id,
  title,
  actionLabel,
  actionTo,
  accentClass = 'text-[#006B52]',
}: {
  id: string;
  title: string;
  actionLabel?: string;
  actionTo?: string;
  accentClass?: string;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#EAEAEA] pb-2">
      <h2 id={id} className={`text-sm font-bold uppercase tracking-wide ${accentClass}`}>
        {title}
      </h2>
      {actionLabel && actionTo && (
        <Link
          to={actionTo}
          className="kb-focus inline-flex items-center gap-0.5 text-xs font-bold text-[#1866DB] hover:underline"
        >
          <span>{actionLabel}</span>
          <ChevronRightIcon className="h-3.5 w-3.5" />
        </Link>
      )}
    </div>
  );
}

/** Section 2: Latest 5–8 actual persisted deliveries & commentary where available. */
export function LatestUpdatesSection({
  matchId,
  state,
}: {
  matchId: string;
  state: SectionAsyncState<BallEvent[]>;
}) {
  const { ref, revealed } = useScrollReveal<HTMLElement>();
  const balls = state.data ? [...state.data].sort((a, b) => b.seq - a.seq).slice(0, 8) : [];

  return (
    <section
      ref={ref}
      aria-labelledby="latest-updates-heading"
      className={`kb-card kb-reveal p-4 ${revealed ? 'kb-reveal-visible' : ''}`}
    >
      <SectionHeading
        id="latest-updates-heading"
        title="Latest Match Updates"
        actionLabel="Full Commentary"
        actionTo={`/matches/${encodeURIComponent(matchId)}?tab=commentary`}
      />

      {state.status === 'loading' || state.status === 'idle' ? (
        <div className="mt-3 space-y-2.5">
          {Array.from({ length: 4 }, (_, i) => (
            <Skeleton key={i} className="h-10 w-full" />
          ))}
        </div>
      ) : state.status === 'error' ? (
        <p className="mt-3 text-xs text-[#B71C1C]">
          {state.error ?? 'Unable to load latest deliveries right now.'}
        </p>
      ) : balls.length === 0 ? (
        <p className="mt-3 text-xs text-[#666666]">
          No deliveries recorded yet for this match. Open the Match Centre to follow live balls.
        </p>
      ) : (
        <ul className="mt-2 divide-y divide-[#EAEAEA]">
          {balls.map((ball) => (
            <li key={ball.seq} className="flex items-start gap-2.5 py-2.5 text-xs">
              <div className="flex w-11 shrink-0 flex-col items-center gap-0.5 pt-0.5">
                <DeliveryChip eventCode={ball.eventCode} isWicket={ball.isWicket} size="sm" />
                <span className="text-[10px] font-medium text-[#666666] tabular-nums">
                  {Math.max(0, ball.over - 1)}.{ball.ballInOver}
                </span>
              </div>
              <div className="min-w-0 flex-1">
                <p className="font-bold text-[#222222]">
                  {ball.bowler} to {ball.batter}
                  <span className="ml-2 font-normal text-[#666666] tabular-nums">
                    ({ball.score.runs}/{ball.score.wickets})
                  </span>
                </p>
                <p className="mt-0.5 leading-snug text-[#444444]">{ball.description}</p>
                {ball.commentary && (
                  <p className="mt-1 rounded-[var(--radius-control)] border-l-2 border-l-[#7C3AED] bg-[#F3EFFE] px-2 py-1 text-[11px] leading-snug text-[#4C1D95]">
                    <span className="mr-1 font-bold text-[#6D28D9]">AI:</span>
                    {ball.commentary}
                  </p>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Section 3: Match Highlights (CRR, RRR, partnership, boundaries, extras, wickets). */
export function MatchHighlightsSection({
  match,
  analyticsState,
}: {
  match: MatchSummary | null;
  analyticsState: SectionAsyncState<MatchAnalyticsDto>;
}) {
  const { ref, revealed } = useScrollReveal<HTMLElement>();
  const inn = match?.currentInnings ?? null;
  const analyticsInn =
    analyticsState.data?.innings.find((i) => i.inningsNumber === inn?.inningsNumber) ??
    analyticsState.data?.innings[analyticsState.data.innings.length - 1] ??
    null;
  const activePartnership =
    analyticsInn?.partnerships.find((p) => p.status === 'ACTIVE') ??
    analyticsInn?.partnerships[analyticsInn.partnerships.length - 1] ??
    null;

  const tiles = [
    {
      label: 'Current RR',
      value: inn?.runRate != null ? inn.runRate.toFixed(2) : '—',
      sub: inn ? `${inn.overs} ov bowled` : 'Waiting',
      color: 'text-[#006B52]',
    },
    ...(inn?.requiredRunRate != null
      ? [
          {
            label: 'Required RR',
            value: inn.requiredRunRate.toFixed(2),
            sub: inn.runsRequired != null ? `${inn.runsRequired} needed` : 'Target set',
            color: 'text-[#B71C1C]',
          },
        ]
      : [
          {
            label: 'Legal Balls',
            value: inn ? String(inn.legalBalls) : '—',
            sub: inn ? `${inn.remainingLegalBalls} left` : 'Waiting',
            color: 'text-[#222222]',
          },
        ]),
    {
      label: 'Boundaries',
      value: analyticsInn ? `${analyticsInn.summary.fours} / ${analyticsInn.summary.sixes}` : '—',
      sub: analyticsInn ? `4s / 6s (${analyticsInn.boundaries.boundaryRuns} runs)` : 'From analytics',
      color: 'text-[#6D28D9]',
    },
    {
      label: 'Partnership',
      value: activePartnership ? `${activePartnership.runs} (${activePartnership.legalBalls})` : '—',
      sub: activePartnership
        ? `${activePartnership.batterA.name.split(' ').pop()} & ${activePartnership.batterB.name.split(' ').pop()}`
        : 'Current stand',
      color: 'text-[#1866DB]',
    },
    {
      label: 'Extras',
      value: analyticsInn ? String(analyticsInn.summary.extras.total) : '—',
      sub: analyticsInn
        ? `w ${analyticsInn.summary.extras.wides} · nb ${analyticsInn.summary.extras.noBalls}`
        : 'Wides / NB / B / LB',
      color: 'text-[#92400E]',
    },
    {
      label: 'Wickets',
      value: inn ? `${inn.wickets} / 10` : '—',
      sub: match ? `Cycle #${match.cycleNumber}` : 'Active cycle',
      color: 'text-[#B71C1C]',
    },
  ];

  return (
    <section
      ref={ref}
      aria-labelledby="match-highlights-heading"
      className={`kb-card kb-reveal p-4 ${revealed ? 'kb-reveal-visible' : ''}`}
    >
      <SectionHeading
        id="match-highlights-heading"
        title="Match Highlights"
        actionLabel="View Analytics"
        actionTo={`/matches/${encodeURIComponent(match?.id ?? 'demo')}?tab=stats`}
      />

      <div
        className={`kb-stagger mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-6 ${
          revealed ? 'kb-reveal-visible' : ''
        }`}
      >
        {tiles.map((t) => (
          <div
            key={t.label}
            className="kb-card-muted flex flex-col justify-between p-2.5"
          >
            <p className="text-[10px] font-bold uppercase tracking-wide text-[#666666]">
              {t.label}
            </p>
            <p className={`mt-1 text-lg font-bold tabular-nums ${t.color}`}>{t.value}</p>
            <p className="mt-0.5 truncate text-[11px] text-[#666666]">{t.sub}</p>
          </div>
        ))}
      </div>
    </section>
  );
}

/** Section 4: Top Performers (leading batter & bowler strictly from actual scorecard data). */
export function TopPerformersSection({
  matchId,
  scorecardState,
}: {
  matchId: string;
  scorecardState: SectionAsyncState<MatchScorecard>;
}) {
  const { ref, revealed } = useScrollReveal<HTMLElement>();
  const topBatter = pickTopBatter(scorecardState.data);
  const topBowler = pickTopBowler(scorecardState.data);

  return (
    <section
      ref={ref}
      aria-labelledby="top-performers-heading"
      className={`kb-card kb-reveal p-4 ${revealed ? 'kb-reveal-visible' : ''}`}
    >
      <SectionHeading
        id="top-performers-heading"
        title="Top Performers"
        actionLabel="Full Scorecard"
        actionTo={`/matches/${encodeURIComponent(matchId)}?tab=scorecard`}
      />

      {scorecardState.status === 'loading' || scorecardState.status === 'idle' ? (
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-20 w-full" />
        </div>
      ) : scorecardState.status === 'error' ? (
        <p className="mt-3 text-xs text-[#B71C1C]">
          {scorecardState.error ?? 'Unable to load scorecard performers.'}
        </p>
      ) : !topBatter && !topBowler ? (
        <p className="mt-3 text-xs text-[#666666]">
          Player performances will appear once deliveries are recorded in this cycle.
        </p>
      ) : (
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <div className="kb-card-muted border-l-4 border-l-[#009270] p-3">
            <p className="text-[10px] font-bold uppercase tracking-wide text-[#006B52]">
              Leading Batter
            </p>
            {topBatter ? (
              <div className="mt-1.5 flex items-baseline justify-between gap-2">
                <div className="min-w-0">
                  <p className="truncate text-sm font-bold text-[#222222]">
                    {topBatter.batter.name}
                    {!topBatter.batter.isOut ? '*' : ''}
                  </p>
                  <p className="text-[11px] text-[#666666]">
                    {topBatter.teamCode} · Inn {topBatter.inningsNumber} · {topBatter.batter.fours}×4,{' '}
                    {topBatter.batter.sixes}×6
                  </p>
                </div>
                <div className="shrink-0 text-right">
                  <p className="text-xl font-bold text-[#222222] tabular-nums">
                    {topBatter.batter.runs}
                    <span className="ml-0.5 text-xs font-medium text-[#666666]">
                      ({topBatter.batter.balls})
                    </span>
                  </p>
                  <p className="text-[11px] font-semibold text-[#006B52] tabular-nums">
                    SR{' '}
                    {topBatter.batter.strikeRate != null
                      ? topBatter.batter.strikeRate.toFixed(1)
                      : '—'}
                  </p>
                </div>
              </div>
            ) : (
              <p className="mt-1 text-xs text-[#666666]">No batting data yet.</p>
            )}
          </div>

          <div className="kb-card-muted border-l-4 border-l-[#D32F2F] p-3">
            <p className="text-[10px] font-bold uppercase tracking-wide text-[#B71C1C]">
              Leading Bowler
            </p>
            {topBowler ? (
              <div className="mt-1.5 flex items-baseline justify-between gap-2">
                <div className="min-w-0">
                  <p className="truncate text-sm font-bold text-[#222222]">
                    {topBowler.bowler.name}
                  </p>
                  <p className="text-[11px] text-[#666666]">
                    {topBowler.teamCode} · Inn {topBowler.inningsNumber} · {topBowler.bowler.overs} ov
                  </p>
                </div>
                <div className="shrink-0 text-right">
                  <p className="text-xl font-bold text-[#B71C1C] tabular-nums">
                    {topBowler.bowler.wickets}/{topBowler.bowler.runsConceded}
                  </p>
                  <p className="text-[11px] font-semibold text-[#555555] tabular-nums">
                    Econ{' '}
                    {topBowler.bowler.economy != null ? topBowler.bowler.economy.toFixed(2) : '—'}
                  </p>
                </div>
              </div>
            ) : (
              <p className="mt-1 text-xs text-[#666666]">No bowling data yet.</p>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

/** Section 5: Predict & Win Points (virtual leaderboard points only). */
export function PredictPreviewSection({ match }: { match: MatchSummary | null }) {
  const { ref, revealed } = useScrollReveal<HTMLElement>();
  const info = getNextPredictionWindowLabel(match);
  const target = `/matches/${encodeURIComponent(match?.id ?? 'demo')}?tab=predictions`;

  return (
    <section
      ref={ref}
      aria-labelledby="predict-preview-heading"
      className={`kb-card kb-reveal border-l-4 border-l-[#D97706] p-4 ${
        revealed ? 'kb-reveal-visible' : ''
      }`}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex h-7 w-7 items-center justify-center rounded-[var(--radius-control)] bg-[#FEF3C7] text-[#92400E]">
              <TargetIcon className="h-4 w-4" />
            </span>
            <h2 id="predict-preview-heading" className="text-sm font-bold uppercase tracking-wide text-[#92400E]">
              Predict & Win Points
            </h2>
            <Badge tone="prediction">Virtual Points Only</Badge>
          </div>
          <p className="mt-2 text-sm font-bold text-[#222222]">{info.headline}</p>
          <p className="mt-0.5 text-xs text-[#666666]">{info.subline}</p>

          <div className="mt-3 flex flex-wrap gap-2">
            {(['0-5 runs', '6-10 runs', '11+ runs'] as const).map((bucket) => (
              <span
                key={bucket}
                className="rounded-[var(--radius-chip)] border border-[#D97706]/40 bg-[#FFFBEB] px-2.5 py-1 text-xs font-bold text-[#92400E]"
              >
                {bucket}
              </span>
            ))}
          </div>
          <p className="mt-2 text-[11px] text-[#555555]">
            Scoring: <strong>10 pts</strong> exact bucket · <strong>3 pts</strong> adjacent bucket ·{' '}
            <strong>0 pts</strong> miss. Rewards are virtual leaderboard points only.
          </p>
        </div>

        <Link
          to={target}
          className="kb-focus inline-flex min-h-10 shrink-0 items-center gap-1.5 rounded-[var(--radius-control)] bg-[#009270] px-4 py-2 text-xs font-bold text-white hover:bg-[#00795C]"
        >
          <span>Make a Prediction</span>
          <ChevronRightIcon className="h-4 w-4" />
        </Link>
      </div>
    </section>
  );
}

/** Section 6: Top 3 Actual Predictors (lazy-loaded when scrolled into view). */
export function TopPredictorsSection({
  matchId,
  state,
  onVisible,
}: {
  matchId: string;
  state: SectionAsyncState<LeaderboardEntry[]>;
  onVisible: () => void;
}) {
  const { ref, revealed } = useScrollReveal<HTMLElement>({ rootMargin: '240px 0px' });

  useEffect(() => {
    if (revealed) onVisible();
  }, [revealed, onVisible]);

  const topThree = state.data ? state.data.slice(0, 3) : [];

  return (
    <section
      ref={ref}
      aria-labelledby="top-predictors-heading"
      className={`kb-card kb-reveal p-4 ${revealed ? 'kb-reveal-visible' : ''}`}
    >
      <SectionHeading
        id="top-predictors-heading"
        title="Top Predictors"
        actionLabel="Full Leaderboard"
        actionTo={`/matches/${encodeURIComponent(matchId)}?tab=leaderboard`}
      />

      {state.status === 'idle' || state.status === 'loading' ? (
        <div className="mt-3 space-y-2">
          <Skeleton className="h-9 w-full" />
          <Skeleton className="h-9 w-full" />
          <Skeleton className="h-9 w-full" />
        </div>
      ) : state.status === 'error' ? (
        <p className="mt-3 text-xs text-[#B71C1C]">
          {state.error ?? 'Unable to load leaderboard right now.'}
        </p>
      ) : topThree.length === 0 ? (
        <p className="mt-3 text-xs text-[#666666]">
          No settled predictions yet. Sign in and predict an upcoming over to appear on the board.
        </p>
      ) : (
        <ol className="mt-2.5 space-y-2">
          {topThree.map((entry) => {
            const rankBadge =
              entry.rank === 1
                ? 'bg-[#D97706] text-white'
                : entry.rank === 2
                  ? 'bg-[#757575] text-white'
                  : 'bg-[#A16207] text-white';
            return (
              <li
                key={entry.userId}
                className="flex items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[#EAEAEA] bg-[#FAFAFA] px-3 py-2 text-xs"
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <span
                    className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[11px] font-bold ${rankBadge}`}
                  >
                    {entry.rank}
                  </span>
                  <div className="min-w-0">
                    <p className="truncate font-bold text-[#222222]">{entry.name}</p>
                    <p className="text-[11px] text-[#666666]">
                      {entry.exactHits} exact · {entry.adjacentHits} adjacent
                    </p>
                  </div>
                </div>
                <span className="inline-flex shrink-0 items-center gap-1 font-bold text-[#006B52] tabular-nums">
                  <TrophyIcon className="h-3.5 w-3.5" />
                  {entry.points} pts
                </span>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}

/** Section 7: AI Match Insights (persisted innings summaries — ZERO AI quota consumed!). */
export function AiInsightsSection({
  matchId,
  state,
  onVisible,
}: {
  matchId: string;
  state: SectionAsyncState<InningsSummaryApiResponse>;
  onVisible: () => void;
}) {
  const { ref, revealed } = useScrollReveal<HTMLElement>({ rootMargin: '240px 0px' });

  useEffect(() => {
    if (revealed) onVisible();
  }, [revealed, onVisible]);

  const completedInnings = (state.data?.summaries ?? []).filter(
    (s) => s.status === 'COMPLETED' && s.summary !== null,
  );
  const latestSummary = completedInnings[completedInnings.length - 1]?.summary ?? null;
  const askBase = `/matches/${encodeURIComponent(matchId)}?tab=ask`;
  const suggestedQuestions = [
    'Who is the top scorer in this match?',
    'Who has the best bowling figures?',
    'What is the current run rate?',
  ];

  return (
    <section
      ref={ref}
      aria-labelledby="ai-insights-heading"
      className={`kb-card kb-reveal border-l-4 border-l-[#7C3AED] p-4 ${
        revealed ? 'kb-reveal-visible' : ''
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#EAEAEA] pb-2">
        <div className="flex items-center gap-2">
          <span className="inline-flex h-6 w-6 items-center justify-center rounded-[var(--radius-control)] bg-[#F3EFFE] text-[#6D28D9]">
            <SparklesIcon className="h-3.5 w-3.5" />
          </span>
          <h2 id="ai-insights-heading" className="text-sm font-bold uppercase tracking-wide text-[#6D28D9]">
            AI Match Insights
          </h2>
        </div>
        <Link
          to={askBase}
          className="kb-focus inline-flex items-center gap-0.5 text-xs font-bold text-[#1866DB] hover:underline"
        >
          <span>Ask the Match</span>
          <ChevronRightIcon className="h-3.5 w-3.5" />
        </Link>
      </div>

      {state.status === 'idle' || state.status === 'loading' ? (
        <div className="mt-3 space-y-2">
          <Skeleton className="h-4 w-3/4" />
          <Skeleton className="h-4 w-full" />
        </div>
      ) : latestSummary ? (
        <ul className="mt-2.5 space-y-1.5 text-xs text-[#333333]">
          {latestSummary.highlights.slice(0, 3).map((h, idx) => (
            <li
              key={h.factId}
              className="rounded-[var(--radius-control)] border border-[#7C3AED]/20 bg-[#F9F6FF] px-3 py-2 leading-snug"
            >
              <p className="font-bold text-[#4C1D95]">
                <span className="mr-1.5 text-[#6D28D9]">#{idx + 1}</span>
                {h.title}
              </p>
              <p className="mt-0.5 text-[#333333]">{h.description}</p>
              <p className="mt-0.5 text-[11px] font-medium text-[#5B21B6]">{h.factLine}</p>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-2.5 text-xs text-[#666666]">
          AI innings summaries appear here automatically after an innings completes. Visiting the
          homepage never consumes AI quota.
        </p>
      )}

      <div className="mt-3 border-t border-[#EAEAEA] pt-2.5">
        <p className="text-[11px] font-bold uppercase tracking-wide text-[#555555]">
          Suggested Questions
        </p>
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          {suggestedQuestions.map((q) => (
            <Link
              key={q}
              to={askBase}
              className="kb-focus rounded-[var(--radius-chip)] border border-[#7C3AED]/30 bg-white px-2.5 py-1 text-[11px] font-semibold text-[#5B21B6] hover:bg-[#F3EFFE]"
            >
              {q}
            </Link>
          ))}
        </div>
      </div>
    </section>
  );
}

/** Section 8: Recent Match Results (completed simulation cycles from analytics.availableCycles). */
export function RecentResultsSection({
  matchId,
  analyticsState,
}: {
  matchId: string;
  analyticsState: SectionAsyncState<MatchAnalyticsDto>;
}) {
  const { ref, revealed } = useScrollReveal<HTMLElement>();
  const completed = (analyticsState.data?.availableCycles ?? [])
    .filter((c) => c.status === 'COMPLETED')
    .slice(0, 5);

  return (
    <section
      ref={ref}
      aria-labelledby="recent-results-heading"
      className={`kb-card kb-reveal p-4 ${revealed ? 'kb-reveal-visible' : ''}`}
    >
      <SectionHeading
        id="recent-results-heading"
        title="Recent Match Results"
        actionLabel="Historical Stats"
        actionTo={`/matches/${encodeURIComponent(matchId)}?tab=stats`}
      />

      {analyticsState.status === 'loading' || analyticsState.status === 'idle' ? (
        <div className="mt-3 space-y-2">
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-full" />
        </div>
      ) : analyticsState.status === 'error' ? (
        <p className="mt-3 text-xs text-[#B71C1C]">
          {analyticsState.error ?? 'Unable to load recent match results.'}
        </p>
      ) : completed.length === 0 ? (
        <p className="mt-3 text-xs text-[#666666]">
          No completed simulation cycles recorded yet. Results appear automatically as cycles finish.
        </p>
      ) : (
        <ul className="mt-2 divide-y divide-[#EAEAEA]">
          {completed.map((cycle) => (
            <li
              key={cycle.cycleNumber}
              className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs"
            >
              <div className="min-w-0">
                <span className="font-bold text-[#222222] tabular-nums">
                  Cycle #{cycle.cycleNumber}
                </span>
                <span className="ml-2 text-[#555555]">
                  {cycle.resultSummary ?? 'Completed'}
                </span>
              </div>
              <Badge tone="slate">Completed</Badge>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Section 9: Promotional Install App Banner (reuses singleton store; hidden in standalone mode). */
export function InstallAppBanner() {
  const { installed } = useSyncExternalStore(
    subscribePwaInstall,
    getPwaInstallSnapshot,
    getServerPwaInstallSnapshot,
  );
  const { ref, revealed } = useScrollReveal<HTMLElement>();

  if (installed) return null;

  return (
    <section
      ref={ref}
      aria-labelledby="install-banner-heading"
      className={`kb-reveal rounded-[var(--radius-card)] border border-[#009270]/35 bg-[#E6F4F1] p-4 shadow-sm ${
        revealed ? 'kb-reveal-visible' : ''
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h2 id="install-banner-heading" className="text-sm font-bold text-[#005943]">
            Install Krikbuzz Live
          </h2>
          <p className="mt-0.5 text-xs text-[#2E574D]">
            Launch straight to live scores, read your last saved scorecard offline, and receive
            optional wicket push alerts right from your home screen or desktop.
          </p>
        </div>
        <div className="shrink-0">
          <InstallAppButton />
        </div>
      </div>
    </section>
  );
}

/** Smooth Back-to-Top button appearing after meaningful vertical scrolling. */
export function BackToTopButton() {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const onScroll = () => {
      setVisible(window.scrollY > 420);
    };
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  if (!visible) return null;

  const scrollToTop = () => {
    const reduce =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    window.scrollTo({ top: 0, behavior: reduce ? 'auto' : 'smooth' });
  };

  return (
    <button
      type="button"
      onClick={scrollToTop}
      aria-label="Back to top"
      className="kb-focus kb-anim-drawer fixed right-4 bottom-[calc(4.75rem+env(safe-area-inset-bottom))] z-20 inline-flex h-10 w-10 items-center justify-center rounded-full border border-[#00795C] bg-[#009270] text-white shadow-md hover:bg-[#00795C] md:bottom-6"
    >
      <ArrowUpIcon className="h-4 w-4" />
    </button>
  );
}
