import { useEffect, useMemo, useRef, useState } from 'react';
import type { CommentaryStatusMode } from '../api/ask';
import { groupRecentOvers } from '../lib/match-ui';
import { isPostHandshakeLiveBall } from '../lib/motion';
import type { BallEvent } from '../types/realtime';
import { ArrowUpIcon, SparklesIcon } from './Icons';
import { Badge, Card, DeliveryChip, EmptyState, SectionHeader } from './ui';

export type CommentaryFilter = 'all' | 'boundaries' | 'wickets';

export interface BallFeedPanelProps {
  recentBalls: BallEvent[];
  commentaryMode: CommentaryStatusMode | null;
  /** Optional replay watermark from WS `connected` frame so sequential replay never animates. */
  replayThroughSeq?: number;
  isLiveConnected?: boolean;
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

export function filterBallsByType(
  balls: ReadonlyArray<BallEvent>,
  filter: CommentaryFilter,
): BallEvent[] {
  if (filter === 'all') return [...balls];
  if (filter === 'wickets') return balls.filter((b) => b.isWicket);
  // Strict boundary filter: uses persisted `isBoundary` so 4lb/4b are excluded.
  return balls.filter((b) => b.isBoundary);
}

/**
 * Dedicated chronological commentary timeline over the bounded live delivery buffer.
 * - Client-side filters (`All`, `Boundaries`, `Wickets`) clearly scope to loaded deliveries.
 * - Clearly distinguishes AI-generated commentary (#A78BFA) from deterministic descriptions.
 * - Preserves reader scroll position when new balls arrive.
 */
export function BallFeedPanel({
  recentBalls,
  commentaryMode,
  replayThroughSeq = 0,
  isLiveConnected = true,
}: BallFeedPanelProps) {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const [isScrolledAway, setIsScrolledAway] = useState(false);
  const [filter, setFilter] = useState<CommentaryFilter>('all');

  const overSummaries = useMemo(() => groupRecentOvers(recentBalls, 4), [recentBalls]);
  const filteredBalls = useMemo(
    () => filterBallsByType(recentBalls, filter),
    [recentBalls, filter],
  );
  const latestSeq = recentBalls[0]?.seq ?? 0;
  const prevLatestSeqRef = useRef<number | null>(null);
  const [animatedSeq, setAnimatedSeq] = useState<number | null>(null);

  // Animate strictly a single post-handshake live ball (suppresses hydration & sequential replay).
  useEffect(() => {
    const prev = prevLatestSeqRef.current;
    prevLatestSeqRef.current = latestSeq > 0 ? latestSeq : null;
    if (!isPostHandshakeLiveBall(prev, latestSeq, replayThroughSeq, isLiveConnected)) {
      return undefined;
    }
    setAnimatedSeq(latestSeq);
    const t = window.setTimeout(() => setAnimatedSeq(null), 260);
    return () => window.clearTimeout(t);
  }, [latestSeq, replayThroughSeq, isLiveConnected]);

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
    <div className="space-y-4">
      <Card labelledBy="feed-heading" className="min-w-0">
        <SectionHeader
          id="feed-heading"
          title="Ball-by-Ball Commentary"
          subtitle={
            recentBalls.length > 0
              ? `Showing ${filteredBalls.length} of latest ${recentBalls.length} buffered deliveries`
              : 'Waiting for next delivery'
          }
          action={
            <span className="font-mono text-[11px] text-[var(--color-text-secondary)] tabular-nums">
              {latestSeq > 0 ? `Latest #${latestSeq}` : 'Standby'}
            </span>
          }
        />

        {/* Client-side filters over the bounded live buffer */}
        <div
          role="group"
          aria-label="Filter commentary deliveries"
          className="mt-3 flex flex-wrap items-center gap-2"
        >
          {([
            { id: 'all' as const, label: 'All deliveries' },
            { id: 'boundaries' as const, label: 'Boundaries' },
            { id: 'wickets' as const, label: 'Wickets' },
          ]).map((opt) => {
            const active = filter === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                aria-pressed={active}
                onClick={() => setFilter(opt.id)}
                className={
                  active
                    ? 'kb-focus min-h-9 rounded-[var(--radius-control)] border border-[var(--color-accent-primary)]/60 bg-[var(--color-accent-primary)]/14 px-3 py-1 text-xs font-semibold text-[var(--color-accent-primary-text)]'
                    : 'kb-focus min-h-9 rounded-[var(--radius-control)] border border-[var(--color-border-default)] bg-[var(--color-bg-base)] px-3 py-1 text-xs font-medium text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)]'
                }
              >
                {opt.label}
              </button>
            );
          })}
          <span className="ml-auto text-[11px] text-[var(--color-text-secondary)]">
            Scoped to live buffer
          </span>
        </div>

        {isScrolledAway && filteredBalls.length > 0 && (
          <div className="mt-3 flex justify-center">
            <button
              type="button"
              onClick={jumpToLatest}
              className="kb-focus inline-flex min-h-9 items-center gap-1.5 rounded-full border border-[var(--color-accent-primary)]/45 bg-[var(--color-accent-primary)]/15 px-3.5 py-1 text-xs font-semibold text-[var(--color-accent-primary-text)] hover:bg-[var(--color-accent-primary)]/25"
            >
              <ArrowUpIcon />
              Jump to latest delivery
            </button>
          </div>
        )}

        <div
          ref={scrollContainerRef}
          onScroll={handleScroll}
          className="kb-scrollbar-subtle mt-3 max-h-[36rem] overflow-y-auto pr-1"
        >
          {recentBalls.length === 0 ? (
            <EmptyState
              title="Connected & listening"
              description="The live stream is active. New deliveries will appear here automatically without refreshing."
            />
          ) : filteredBalls.length === 0 ? (
            <EmptyState
              title={`No ${filter} in latest ${recentBalls.length} deliveries`}
              description="Switch back to All deliveries to see the full live buffer."
            />
          ) : (
            <ul
              aria-label="Live ball-by-ball feed"
              className="divide-y divide-[var(--color-border-subtle)]/80"
            >
              {filteredBalls.map((ball) => {
                const extraLabel = getExtraLabel(ball);
                return (
                  <li
                    key={ball.seq}
                    className={`flex items-start gap-3 py-3.5 transition ${
                      animatedSeq === ball.seq ? 'kb-anim-feed-enter' : ''
                    } ${
                      ball.isWicket
                        ? 'rounded-[var(--radius-control)] border-l-2 border-l-[#D32F2F] bg-[#FDECEC] px-2.5'
                        : ball.eventCode === '6'
                          ? 'rounded-[var(--radius-control)] border-l-2 border-l-[#7C3AED] bg-[#F3EFFE] px-2.5'
                          : ball.eventCode === '4'
                            ? 'rounded-[var(--radius-control)] border-l-2 border-l-[#009270] bg-[#E6F4F1] px-2.5'
                            : ''
                    }`}
                  >
                    <div className="flex w-12 shrink-0 flex-col items-center gap-1 pt-0.5">
                      <DeliveryChip eventCode={ball.eventCode} isWicket={ball.isWicket} />
                      <span className="font-mono text-[10px] tabular-nums text-[var(--color-text-secondary)]">
                        {getBallOverLabel(ball)}
                      </span>
                    </div>

                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <p className="text-xs font-semibold text-[var(--color-text-primary)]">
                          {ball.bowler} to {ball.batter}
                          {extraLabel && (
                            <span className="ml-2 rounded border border-[var(--color-status-warning)]/35 bg-[var(--color-status-warning)]/12 px-1.5 py-0.5 text-[10px] font-semibold text-[var(--color-status-warning-text)]">
                              Extras: {extraLabel}
                            </span>
                          )}
                        </p>
                        <span className="font-mono text-[11px] tabular-nums text-[var(--color-text-secondary)]">
                          {ball.score.runs}/{ball.score.wickets} · #{ball.seq}
                        </span>
                      </div>

                      <p className="mt-1 text-sm leading-snug text-[var(--color-text-primary)]">
                        {ball.description}
                      </p>

                      {ball.commentary ? (
                        <div className="mt-2 rounded-[var(--radius-control)] border border-[#7C3AED]/30 bg-[#F3EFFE] px-3 py-2 text-xs leading-relaxed text-[#4C1D95]">
                          <Badge tone="ai" className="mr-2 align-middle">
                            <SparklesIcon className="h-3 w-3" />
                            AI Commentary
                          </Badge>
                          <span>{ball.commentary}</span>
                        </div>
                      ) : (
                        <p className="mt-1 text-[11px] text-[var(--color-text-secondary)]">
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

      <div className="grid gap-4 sm:grid-cols-2">
        <Card labelledBy="recent-overs-heading">
          <SectionHeader
            id="recent-overs-heading"
            title="Recent Overs"
            subtitle="Summary of deliveries received in this session"
          />

          {overSummaries.length === 0 ? (
            <p className="mt-3 text-xs text-[var(--color-text-secondary)]">
              Over summaries appear once live deliveries arrive.
            </p>
          ) : (
            <ul className="mt-3 space-y-2.5">
              {overSummaries.map((ov) => (
                <li key={ov.key} className="kb-card-muted p-3">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-semibold text-[var(--color-text-primary)] tabular-nums">
                      Inn {ov.innings} · Over {ov.over}
                    </span>
                    <span className="font-mono text-[var(--color-text-secondary)] tabular-nums">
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
          <h3 id="legend-heading" className="kb-label">
            Delivery Legend
          </h3>
          <div className="mt-3 grid grid-cols-2 gap-2 text-xs text-[var(--color-text-secondary)]">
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
      </div>
    </div>
  );
}
