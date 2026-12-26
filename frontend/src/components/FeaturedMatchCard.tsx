import { Link } from 'react-router-dom';
import { formatChaseRequirement } from '../lib/match-ui';
import type { MatchSummary } from '../types/realtime';
import { ChevronRightIcon } from './Icons';
import { TeamBadge } from './TeamBadge';
import { Badge, ScoreNumber, Skeleton, StatusIndicator } from './ui';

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

function MatchStatusBadge({
  match,
  isStaleOrOffline,
}: {
  match: MatchSummary;
  isStaleOrOffline: boolean;
}) {
  if (isStaleOrOffline) {
    return <StatusIndicator kind="offline" label="Cached Snapshot" announce={false} />;
  }
  if (match.status === 'LIVE') {
    return <StatusIndicator kind="live" label="Live" announce={false} />;
  }
  return <StatusIndicator kind="completed" label="Completed" announce={false} />;
}

/**
 * Primary light-theme homepage match panel (Cricbuzz-inspired broadcast card).
 * Displays strictly fields returned by `GET /api/matches` — zero fabricated stats.
 */
export function FeaturedMatchCard({
  match,
  isStaleOrOffline = false,
}: {
  match: MatchSummary;
  isStaleOrOffline?: boolean;
}) {
  const inn = match.currentInnings;
  const battingSide = resolveBattingSide(match);
  const chaseLine = inn
    ? formatChaseRequirement({
        target: inn.target,
        runsRequired: inn.runsRequired,
        remainingLegalBalls: inn.remainingLegalBalls,
        resultSummary: match.resultSummary,
      })
    : null;
  const matchPath = `/matches/${encodeURIComponent(match.id)}`;

  return (
    <article
      aria-labelledby={`featured-match-${match.id}`}
      className="kb-card overflow-hidden p-4 sm:p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#EAEAEA] pb-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <MatchStatusBadge match={match} isStaleOrOffline={isStaleOrOffline} />
          {match.isSimulated && <Badge tone="emerald">Simulated</Badge>}
          {inn?.isFreeHit && <Badge tone="prediction">Free Hit</Badge>}
        </div>
        <p className="text-xs font-medium text-[#666666] tabular-nums">
          T20 · {match.maxOvers} overs · Cycle #{match.cycleNumber}
        </p>
      </div>

      <div className="mt-3 grid gap-4 md:grid-cols-[minmax(0,1fr)_auto] md:items-center">
        <div className="min-w-0 space-y-3">
          <div>
            <h2
              id={`featured-match-${match.id}`}
              className="text-lg font-bold tracking-tight text-[#222222] sm:text-xl"
            >
              {match.title}
            </h2>
            <p className="mt-0.5 text-xs text-[#666666]">
              {match.teamA.name} ({match.teamA.code}) vs {match.teamB.name} ({match.teamB.code})
            </p>
          </div>

          <div className="divide-y divide-[#EAEAEA] rounded-[var(--radius-control)] border border-[#E5E5E5] bg-white">
            {([
              { team: match.teamA, side: 'A' as const },
              { team: match.teamB, side: 'B' as const },
            ]).map(({ team, side }) => {
              const isBatting = battingSide === side;
              return (
                <div
                  key={team.code}
                  className={`flex items-center justify-between gap-3 px-3 py-2.5 ${
                    isBatting ? 'bg-[#F2F9F7]' : 'bg-white'
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <TeamBadge code={team.code} name={team.name} isBatting={isBatting} />
                    <div className="min-w-0">
                      <p className="truncate text-sm font-bold text-[#222222]">
                        {team.name}
                      </p>
                      <p className="text-[11px] font-medium uppercase tracking-wide text-[#666666]">
                        {team.code}
                        {isBatting ? ' · Batting' : inn ? ' · Bowling' : ''}
                      </p>
                    </div>
                  </div>
                  {isBatting && inn && (
                    <div className="shrink-0 text-right">
                      <ScoreNumber
                        value={`${inn.runs}/${inn.wickets}`}
                        variant="compact"
                        className="text-[#222222]"
                      />
                      <p className="text-[11px] font-medium text-[#666666] tabular-nums">
                        {inn.overs}/{match.maxOvers}.0 ov
                      </p>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {inn ? (
            <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 rounded-[var(--radius-control)] border border-[#EAEAEA] bg-[#F5F5F5] px-3 py-2 text-xs">
              <div>
                <span className="kb-label mr-1">Inn</span>
                <span className="font-bold text-[#222222] tabular-nums">
                  {inn.inningsNumber}
                </span>
              </div>
              <div>
                <span className="kb-label mr-1">CRR</span>
                <span className="font-bold text-[#006B52] tabular-nums">
                  {inn.runRate !== null ? inn.runRate.toFixed(2) : '—'}
                </span>
              </div>
              {inn.target !== null && (
                <div>
                  <span className="kb-label mr-1">Target</span>
                  <span className="font-bold text-[#222222] tabular-nums">
                    {inn.target}
                  </span>
                </div>
              )}
              {inn.requiredRunRate !== null && (
                <div>
                  <span className="kb-label mr-1">RRR</span>
                  <span className="font-bold text-[#B71C1C] tabular-nums">
                    {inn.requiredRunRate.toFixed(2)}
                  </span>
                </div>
              )}
            </div>
          ) : (
            <p className="kb-card-muted px-3 py-2 text-xs text-[#666666]">
              Match initialized — waiting for the first delivery of this cycle.
            </p>
          )}

          {match.resultSummary && (
            <p className="text-xs font-bold text-[#1866DB]">
              {match.resultSummary}
            </p>
          )}
          {!match.resultSummary && chaseLine && (
            <p className="text-xs font-bold text-[#B71C1C] tabular-nums">
              {chaseLine}
            </p>
          )}
        </div>

        <div className="flex flex-col items-stretch gap-2.5 md:min-w-44 md:items-end md:border-l md:border-[#EAEAEA] md:pl-5">
          {inn && (
            <div className="hidden md:block md:text-right">
              <p className="kb-label">{inn.battingTeam} Score</p>
              <ScoreNumber
                value={`${inn.runs}/${inn.wickets}`}
                variant="broadcast"
                className="mt-0.5 text-[#222222]"
              />
              <p className="mt-0.5 text-xs text-[#666666] tabular-nums">
                {inn.overs} / {match.maxOvers}.0 overs
              </p>
            </div>
          )}

          <Link
            to={matchPath}
            className="kb-focus inline-flex min-h-10 items-center justify-center gap-1.5 rounded-[var(--radius-control)] bg-[#009270] px-4 py-2 text-sm font-bold text-white hover:bg-[#00795C]"
          >
            <span>Open Match Centre</span>
            <ChevronRightIcon className="h-4 w-4" />
          </Link>

          <div className="flex flex-wrap justify-center gap-3 text-xs font-semibold md:justify-end">
            <Link to={`${matchPath}?tab=scorecard`} className="text-[#1866DB] hover:underline">
              Scorecard
            </Link>
            <Link to={`${matchPath}?tab=commentary`} className="text-[#1866DB] hover:underline">
              Commentary
            </Link>
          </div>
        </div>
      </div>
    </article>
  );
}

/** Secondary compact card used when the API returns more than one match. */
export function MatchSummaryCard({
  match,
  isStaleOrOffline = false,
  onSelectPreview,
}: {
  match: MatchSummary;
  isStaleOrOffline?: boolean;
  onSelectPreview?: (matchId: string) => void;
}) {
  const inn = match.currentInnings;
  const matchPath = `/matches/${encodeURIComponent(match.id)}`;

  return (
    <article
      aria-labelledby={`match-card-${match.id}`}
      className="kb-card flex h-full flex-col justify-between p-4"
    >
      <div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <MatchStatusBadge match={match} isStaleOrOffline={isStaleOrOffline} />
            {match.isSimulated && <Badge tone="emerald">Simulated</Badge>}
          </div>
          <span className="text-[11px] text-[#666666] tabular-nums">
            T20 · Cycle #{match.cycleNumber}
          </span>
        </div>

        <div className="mt-2.5 flex items-center gap-2">
          <TeamBadge code={match.teamA.code} name={match.teamA.name} size="sm" />
          <span className="text-xs font-bold text-[#666666]">vs</span>
          <TeamBadge code={match.teamB.code} name={match.teamB.name} size="sm" />
        </div>

        <h3
          id={`match-card-${match.id}`}
          className="mt-2 text-sm font-bold text-[#222222]"
        >
          {match.title}
        </h3>
        <p className="mt-0.5 text-xs text-[#666666]">
          {match.teamA.name} vs {match.teamB.name}
        </p>

        {inn ? (
          <div className="kb-card-muted mt-3 flex items-center justify-between gap-3 px-3 py-2">
            <div className="min-w-0">
              <p className="kb-label">
                Inn {inn.inningsNumber} · {inn.battingTeam}
              </p>
              <div className="mt-0.5 flex items-baseline gap-2">
                <ScoreNumber
                  value={`${inn.runs}/${inn.wickets}`}
                  variant="compact"
                  className="text-[#222222]"
                />
                <span className="text-xs text-[#666666] tabular-nums">
                  ({inn.overs}/{match.maxOvers}.0)
                </span>
              </div>
            </div>
            <div className="shrink-0 text-right">
              <p className="kb-label">CRR</p>
              <p className="mt-0.5 text-sm font-bold text-[#006B52] tabular-nums">
                {inn.runRate !== null ? inn.runRate.toFixed(2) : '—'}
              </p>
            </div>
          </div>
        ) : (
          <p className="kb-card-muted mt-3 px-3 py-2 text-xs text-[#666666]">
            Waiting for first delivery.
          </p>
        )}

        {match.resultSummary && (
          <p className="mt-2 text-xs font-semibold text-[#1866DB]">
            {match.resultSummary}
          </p>
        )}
      </div>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[#EAEAEA] pt-2.5">
        {onSelectPreview ? (
          <button
            type="button"
            onClick={() => onSelectPreview(match.id)}
            className="kb-focus rounded-[var(--radius-control)] border border-[#009270]/40 bg-[#E6F4F1] px-2.5 py-1 text-[11px] font-bold text-[#006B52] hover:bg-[#D5ECE7]"
          >
            Feature here
          </button>
        ) : (
          <span />
        )}
        <Link
          to={matchPath}
          className="kb-focus inline-flex items-center gap-0.5 text-xs font-bold text-[#1866DB] hover:underline"
        >
          <span>Open Match Centre</span>
          <ChevronRightIcon className="h-4 w-4" />
        </Link>
      </div>
    </article>
  );
}

/** Matching light-theme loading skeleton for the featured match card. */
export function FeaturedMatchSkeleton() {
  return (
    <div aria-busy="true" aria-label="Loading featured match" className="kb-card p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#EAEAEA] pb-2.5">
        <div className="flex gap-2">
          <Skeleton className="h-5 w-16 rounded-full" />
          <Skeleton className="h-5 w-20 rounded-full" />
        </div>
        <Skeleton className="h-4 w-32" />
      </div>
      <div className="mt-3 space-y-3">
        <Skeleton className="h-6 w-64 max-w-full" />
        <Skeleton className="h-20 w-full" />
        <Skeleton className="h-9 w-full" />
      </div>
    </div>
  );
}
