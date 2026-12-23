import { useMemo, useRef, useState } from 'react';
import type { CommentaryStatusMode } from '../api/ask';
import { groupRecentOvers } from '../lib/match-ui';
import type { BallEvent } from '../types/realtime';
import { ArrowUpIcon } from './Icons';
import { Card, DeliveryChip, EmptyState, SectionHeader } from './ui';

export interface BallFeedPanelProps {
  recentBalls: BallEvent[];
  commentaryMode: CommentaryStatusMode | null;
}

function getExtraLabel(ball: BallEvent): string | null {
  if (ball.extraType === 'NONE' && ball.extraRuns === 0) return null;
  const parts: string[] = [];
  if (ball.wideRuns > 0) parts.push(`${ball.wideRuns}wd`);
  if (ball.noBallRuns > 0) parts.push(`${ball.noBallRuns}nb`);
  if (ball.byeRuns > 0) parts.push(`${ball.byeRuns}b`);
  if (ball.legByeRuns > 0) parts.push(`${ball.legByeRuns}lb`);
  return parts.length > 0 ? parts.join(' + ') : ball.extraType.toLowerCase();
}

function getBallOverLabel(ball: BallEvent): string {
  // 1-indexed over displayed as cricket notation (e.g. Over 1, Ball 3 -> "0.3").
  return `${Math.max(0, ball.over - 1)}.${ball.ballInOver}`;
}

/**
 * Live ball-by-ball feed with recent over summaries, clear wicket/boundary distinction,
 * separate AI commentary states (disabled / pending / unavailable), and non-disruptive
 * scroll handling when a fan is reading older deliveries.
 */
export function BallFeedPanel({ recentBalls, commentaryMode }: BallFeedPanelProps) {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const [isScrolledAway, setIsScrolledAway] = useState(false);

  const overSummaries = useMemo(() => groupRecentOvers(recentBalls, 4), [recentBalls]);
  const latestSeq = recentBalls[0]?.seq ?? 0;

  const handleScroll = () => {
    const el = scrollContainerRef.current;
    if (!el) return;
    setIsScrolledAway(el.scrollTop > 120);
  };

  const jumpToLatest = () => {
    const el = scrollContainerRef.current;
    if (el) {
      el.scrollTo({ top: 0, behavior: 'smooth' });
    }
    setIsScrolledAway(false);
  };

  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_310px]">
      <Card labelledBy="feed-heading" className="min-w-0">
        <SectionHeader
          id="feed-heading"
          title="Ball-by-Ball Commentary"
          subtitle={
            recentBalls.length > 0
              ? `Showing latest ${recentBalls.length} live deliveries (bounded buffer)`
              : 'Waiting for next delivery'
          }
          action={
            <span className="font-mono text-[11px] text-slate-400">
              {latestSeq > 0 ? `Latest #${latestSeq}` : 'Standby'}
            </span>
          }
        />

        {isScrolledAway && recentBalls.length > 0 && (
          <div className="mt-3 flex justify-center">
            <button
              type="button"
              onClick={jumpToLatest}
              className="kb-focus inline-flex items-center gap-1.5 rounded-full border border-emerald-500/40 bg-emerald-500/15 px-3 py-1 text-xs font-semibold text-emerald-300 transition hover:bg-emerald-500/25"
            >
              <ArrowUpIcon />
              Jump to latest delivery
            </button>
          </div>
        )}

        <div
          ref={scrollContainerRef}
          onScroll={handleScroll}
          className="kb-scrollbar-subtle mt-3 max-h-[34rem] overflow-y-auto pr-1"
        >
          {recentBalls.length === 0 ? (
            <EmptyState
              title="Connected & listening"
              description="The live stream is active. New deliveries will appear here automatically without refreshing."
            />
          ) : (
            <ul
              aria-label="Live ball-by-ball feed"
              className="divide-y divide-pitch-800/80"
            >
              {recentBalls.map((ball) => {
                const extraLabel = getExtraLabel(ball);
                return (
                  <li
                    key={ball.seq}
                    className={`flex items-start gap-3 py-3.5 transition ${
                      ball.isWicket
                        ? 'rounded-lg bg-red-500/5 px-2'
                        : ball.eventCode === '6'
                          ? 'rounded-lg bg-emerald-500/5 px-2'
                          : ''
                    }`}
                  >
                    <div className="flex w-12 shrink-0 flex-col items-center gap-1 pt-0.5">
                      <DeliveryChip eventCode={ball.eventCode} isWicket={ball.isWicket} />
                      <span className="font-mono text-[10px] tabular-nums text-slate-400">
                        {getBallOverLabel(ball)}
                      </span>
                    </div>

                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <p className="text-xs font-semibold text-slate-300">
                          {ball.bowler} to {ball.batter}
                          {extraLabel && (
                            <span className="ml-2 rounded border border-amber-400/35 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-amber-200">
                              Extras: {extraLabel}
                            </span>
                          )}
                        </p>
                        <span className="font-mono text-[11px] tabular-nums text-slate-500">
                          {ball.score.runs}/{ball.score.wickets} · #{ball.seq}
                        </span>
                      </div>

                      <p className="mt-1 text-sm leading-snug text-slate-100">
                        {ball.description}
                      </p>

                      {ball.commentary ? (
                        <p className="mt-2 rounded-lg border border-emerald-500/25 bg-emerald-500/8 px-3 py-1.5 text-xs leading-relaxed text-emerald-100">
                          <span className="mr-1.5 font-bold uppercase tracking-wider text-emerald-400">
                            AI
                          </span>
                          {ball.commentary}
                        </p>
                      ) : (
                        <p className="mt-1 text-[11px] text-slate-500">
                          Play-by-play ·{' '}
                          {commentaryMode === 'disabled'
                            ? 'AI commentary disabled'
                            : commentaryMode === 'unavailable'
                              ? 'AI commentary unavailable'
                              : 'AI commentary pending'}
                        </p>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </Card>

      <aside className="min-w-0 space-y-4">
        <Card labelledBy="recent-overs-heading">
          <SectionHeader
            id="recent-overs-heading"
            title="Recent Overs"
            subtitle="Summary of deliveries received in this session"
          />

          {overSummaries.length === 0 ? (
            <p className="mt-3 text-xs text-slate-400">
              Over summaries appear once live deliveries arrive.
            </p>
          ) : (
            <ul className="mt-3 space-y-2.5">
              {overSummaries.map((ov) => (
                <li key={ov.key} className="kb-card-muted p-3">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-semibold text-slate-200 tabular-nums">
                      Inn {ov.innings} · Over {ov.over}
                    </span>
                    <span className="font-mono text-slate-300 tabular-nums">
                      {ov.totalRuns}r{ov.wickets > 0 ? ` · ${ov.wickets}w` : ''}
                    </span>
                  </div>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {ov.deliveries.map((d) => (
                      <DeliveryChip
                        key={d.seq}
                        eventCode={d.eventCode}
                        isWicket={d.isWicket}
                        size="sm"
                      />
                    ))}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card labelledBy="legend-heading">
          <h3 id="legend-heading" className="text-xs font-semibold uppercase tracking-wide text-slate-400">
            Delivery Legend
          </h3>
          <div className="mt-3 grid grid-cols-2 gap-2 text-xs text-slate-300">
            <div className="flex items-center gap-2">
              <DeliveryChip eventCode="W" isWicket size="sm" />
              <span>Wicket</span>
            </div>
            <div className="flex items-center gap-2">
              <DeliveryChip eventCode="6" isWicket={false} size="sm" />
              <span>Six</span>
            </div>
            <div className="flex items-center gap-2">
              <DeliveryChip eventCode="4" isWicket={false} size="sm" />
              <span>Four</span>
            </div>
            <div className="flex items-center gap-2">
              <DeliveryChip eventCode="Wd" isWicket={false} size="sm" />
              <span>Extra</span>
            </div>
            <div className="flex items-center gap-2">
              <DeliveryChip eventCode="1" isWicket={false} size="sm" />
              <span>Runs</span>
            </div>
            <div className="flex items-center gap-2">
              <DeliveryChip eventCode="0" isWicket={false} size="sm" />
              <span>Dot ball</span>
            </div>
          </div>
        </Card>
      </aside>
    </div>
  );
}
