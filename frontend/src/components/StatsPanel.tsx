import { useState } from 'react';
import type { MatchAnalyticsDto } from '../types/realtime';
import {
  BoundaryBreakdownBar,
  MomentumTrendList,
  OverRunsBarChart,
  PartnershipsView,
  PhaseBreakdownGrid,
  RunRateChart,
  RunsWormChart,
  WicketTimelineList,
} from './AnalyticsCharts';
import { RefreshIcon } from './Icons';
import {
  Badge,
  Button,
  ChartCard,
  DataTableContainer,
  EmptyState,
  ErrorBanner,
  SkeletonCard,
  StatCard,
} from './ui';

export interface StatsPanelProps {
  analytics: MatchAnalyticsDto | null;
  loading: boolean;
  error: string | null;
  isStaleOffline: boolean;
  selectedCycle: number | undefined;
  onSelectCycle: (cycle: number | undefined) => void;
  onRefresh: () => void;
  isOnline: boolean;
}

/**
 * Authoritative Match Analytics dashboard (`GET /api/matches/:id/analytics`).
 * Uses native SVG charts (zero charting libraries), never fabricates win probability,
 * and shows explicit stale/offline messaging when connectivity drops.
 */
export function StatsPanel({
  analytics,
  loading,
  error,
  isStaleOffline,
  selectedCycle,
  onSelectCycle,
  onRefresh,
  isOnline,
}: StatsPanelProps) {
  const [selectedInningsNum, setSelectedInningsNum] = useState<number | null>(null);

  if (loading && !analytics) {
    return (
      <div className="space-y-4">
        <SkeletonCard rows={4} />
        <SkeletonCard rows={5} />
      </div>
    );
  }

  if (error && !analytics) {
    return (
      <ErrorBanner
        title="Unable to load match analytics"
        message={error}
        onRetry={isOnline ? onRefresh : undefined}
      />
    );
  }

  if (!analytics || analytics.innings.length === 0) {
    return (
      <EmptyState
        title={isOnline ? 'No analytics available yet' : 'Analytics unavailable offline'}
        description={
          isOnline
            ? 'Charts and phase breakdowns populate once deliveries are persisted for this match cycle.'
            : 'Analytics are not cached for offline browsing. Reconnect to load authoritative match statistics.'
        }
        action={
          isOnline ? (
            <Button variant="primary" size="sm" onClick={onRefresh}>
              Check again
            </Button>
          ) : undefined
        }
      />
    );
  }

  const activeInnings =
    analytics.innings.find((i) => i.inningsNumber === selectedInningsNum) ??
    analytics.innings[analytics.innings.length - 1]!;

  return (
    <div className="space-y-4 sm:space-y-5">
      {/* Header controls: Cycle + Innings selectors + refresh */}
      <div className="kb-card flex flex-wrap items-center justify-between gap-3 p-4">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex items-center gap-2">
            <label
              htmlFor="stats-cycle-select"
              className="kb-label shrink-0"
            >
              Cycle
            </label>
            <select
              id="stats-cycle-select"
              value={selectedCycle ?? analytics.cycleNumber}
              onChange={(e) => {
                const next = Number(e.target.value);
                if (Number.isFinite(next) && next > 0) {
                  setSelectedInningsNum(null);
                  onSelectCycle(next);
                }
              }}
              className="kb-focus min-h-9 rounded-[var(--radius-control)] border border-[var(--color-border-default)] bg-[var(--color-bg-base)] px-2.5 py-1 text-xs font-medium text-[var(--color-text-primary)]"
            >
              {analytics.availableCycles.map((c) => (
                <option key={c.cycleNumber} value={c.cycleNumber}>
                  Cycle #{c.cycleNumber} ({c.status === 'LIVE' ? 'Live' : 'Completed'})
                </option>
              ))}
            </select>
          </div>

          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Innings filter">
            {analytics.innings.map((inn) => {
              const active = inn.inningsNumber === activeInnings.inningsNumber;
              return (
                <button
                  key={inn.inningsNumber}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setSelectedInningsNum(inn.inningsNumber)}
                  className={
                    active
                      ? 'kb-focus min-h-9 rounded-[var(--radius-control)] border border-[var(--color-accent-primary)]/60 bg-[var(--color-accent-primary)]/14 px-3 py-1 text-xs font-semibold text-[var(--color-accent-primary-text)]'
                      : 'kb-focus min-h-9 rounded-[var(--radius-control)] border border-[var(--color-border-default)] bg-[var(--color-bg-base)] px-3 py-1 text-xs font-medium text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)]'
                  }
                >
                  {inn.battingTeam.code} · Inn {inn.inningsNumber}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex items-center gap-2">
          <Badge tone={analytics.isCurrentCycle && analytics.cycleStatus === 'LIVE' ? 'emerald' : 'slate'}>
            {analytics.isCurrentCycle ? 'Current Cycle' : 'Historical Cycle'}
          </Badge>
          <Button
            variant="secondary"
            size="sm"
            loading={loading}
            disabled={!isOnline}
            onClick={onRefresh}
          >
            <RefreshIcon className="h-3.5 w-3.5" />
            <span>{isOnline ? 'Refresh' : 'Offline'}</span>
          </Button>
        </div>
      </div>

      {isStaleOffline && (
        <div
          role="status"
          aria-live="polite"
          className="rounded-[var(--radius-card)] border border-[var(--color-status-warning)]/35 bg-[var(--color-status-warning)]/10 px-4 py-2.5 text-xs text-[var(--color-status-warning-text)]"
        >
          Offline — showing last loaded in-memory analytics (Seq #{analytics.lastIncludedSeq}).
        </div>
      )}

      {/* Key stat tiles for selected innings */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <StatCard
          label={`${activeInnings.battingTeam.code} Score`}
          value={`${activeInnings.summary.runs}/${activeInnings.summary.wickets}`}
          description={`${activeInnings.summary.overs} / ${analytics.maxOvers}.0 ov`}
        />
        <StatCard
          label="Run Rate"
          value={activeInnings.summary.runRate !== null ? activeInnings.summary.runRate.toFixed(2) : '—'}
          unit="rpo"
          accent="primary"
          description={`${activeInnings.summary.legalBalls} legal balls`}
        />
        <StatCard
          label="Boundaries"
          value={`${activeInnings.summary.fours} / ${activeInnings.summary.sixes}`}
          description="Fours / Sixes"
          accent="ai"
        />
        <StatCard
          label={activeInnings.summary.target !== null ? 'Target' : 'Extras'}
          value={
            activeInnings.summary.target !== null
              ? activeInnings.summary.target
              : activeInnings.summary.extras.total
          }
          accent={activeInnings.summary.target !== null ? 'prediction' : 'default'}
          description={
            activeInnings.summary.target !== null
              ? `Req ${activeInnings.summary.runsRequired ?? 0} off ${activeInnings.summary.remainingLegalBalls}b`
              : `w ${activeInnings.summary.extras.wides}, nb ${activeInnings.summary.extras.noBalls}`
          }
        />
      </div>

      {/* Runs progression worm */}
      <ChartCard
        id="stats-worm-title"
        title="Runs Progression (Worm)"
        subtitle={`Cycle #${analytics.cycleNumber} · Seq #${analytics.lastIncludedSeq} · Cumulative runs vs legal overs`}
      >
        <RunsWormChart innings={analytics.innings} maxOvers={analytics.maxOvers} />
      </ChartCard>

      {/* Over-by-over & run-rate side by side on wide screens */}
      <div className="grid gap-4 xl:grid-cols-2">
        <ChartCard
          id="stats-overs-title"
          title={`Over-by-Over Runs — ${activeInnings.battingTeam.code}`}
          subtitle="Total runs per over including extras"
        >
          <OverRunsBarChart overs={activeInnings.overs} teamCode={activeInnings.battingTeam.code} />
        </ChartCard>

        <ChartCard
          id="stats-rr-title"
          title="Run-Rate Comparison"
          subtitle={
            activeInnings.summary.target !== null
              ? 'Cumulative CRR vs Required Run Rate (chase)'
              : 'Cumulative Current Run Rate across played overs'
          }
        >
          <RunRateChart
            points={activeInnings.runRateProgression}
            hasTarget={activeInnings.summary.target !== null}
          />
        </ChartCard>
      </div>

      {/* T20 Phases & Boundary Breakdown */}
      <ChartCard
        id="stats-phases-title"
        title={`T20 Phase Breakdown — ${activeInnings.battingTeam.code}`}
        subtitle="Only played phases are shown (Powerplay 1–6 · Middle 7–15 · Death 16–20)"
      >
        <PhaseBreakdownGrid phases={activeInnings.phases} />
      </ChartCard>

      <ChartCard
        id="stats-boundaries-title"
        title="Boundary & Run Mix"
        subtitle="Persisted boundary flags only (4lb / 4b are counted under extras, never batter fours)"
      >
        <BoundaryBreakdownBar boundaries={activeInnings.boundaries} />
      </ChartCard>

      {/* Partnerships & Momentum */}
      <div className="grid gap-4 xl:grid-cols-2">
        <ChartCard
          id="stats-partnerships-title"
          title={`Partnerships — ${activeInnings.battingTeam.code}`}
          subtitle="Reconstructed from persisted batter pairs and wickets"
        >
          <PartnershipsView partnerships={activeInnings.partnerships} />
        </ChartCard>

        <ChartCard
          id="stats-momentum-title"
          title="Scoring Momentum (Rolling 3-Over Trend)"
          subtitle="Transparent recent scoring rate — NOT win probability"
        >
          <MomentumTrendList momentum={activeInnings.momentum} />
        </ChartCard>
      </div>

      {/* Wicket timeline */}
      <ChartCard
        id="stats-wickets-title"
        title={`Wicket Timeline — ${activeInnings.battingTeam.code}`}
        subtitle="Exact persisted dismissals (run-outs do not credit the bowler)"
      >
        <WicketTimelineList wickets={activeInnings.wickets} />
      </ChartCard>

      {/* Accessible tabular alternative for over-by-over data */}
      {activeInnings.overs.length > 0 && (
        <ChartCard
          id="stats-over-table-title"
          title="Over-by-Over Summary Table"
          subtitle="Accessible tabular view of over runs, extras, wickets, and legal balls"
        >
          <DataTableContainer>
            <table className="w-full min-w-[460px] text-left text-xs">
              <caption className="sr-only">
                Over-by-over summary for {activeInnings.battingTeam.name}
              </caption>
              <thead>
                <tr className="border-b border-[var(--color-border-subtle)] text-[11px] uppercase tracking-wider text-[var(--color-text-secondary)]">
                  <th scope="col" className="pb-2 pr-3">Over</th>
                  <th scope="col" className="pb-2 pr-3 text-right">Runs</th>
                  <th scope="col" className="pb-2 pr-3 text-right">Bat</th>
                  <th scope="col" className="pb-2 pr-3 text-right">Ext</th>
                  <th scope="col" className="pb-2 pr-3 text-right">Wkts</th>
                  <th scope="col" className="pb-2 pr-3 text-right">4s/6s</th>
                  <th scope="col" className="pb-2 text-right">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--color-border-subtle)]/70 tabular-nums">
                {activeInnings.overs.map((ov) => (
                  <tr key={ov.overNumber}>
                    <td className="py-2 pr-3 font-semibold text-[var(--color-text-primary)]">
                      {ov.overNumber}
                    </td>
                    <td className="py-2 pr-3 text-right font-bold text-[var(--color-text-primary)]">
                      {ov.totalRuns}
                    </td>
                    <td className="py-2 pr-3 text-right text-[var(--color-text-secondary)]">
                      {ov.batterRuns}
                    </td>
                    <td className="py-2 pr-3 text-right text-[var(--color-text-secondary)]">
                      {ov.extras}
                    </td>
                    <td className="py-2 pr-3 text-right font-semibold text-[#B71C1C]">{ov.wickets}</td>
                    <td className="py-2 pr-3 text-right text-[var(--color-text-secondary)]">
                      {ov.fours}/{ov.sixes}
                    </td>
                    <td className="py-2 text-right text-[11px] text-[var(--color-text-secondary)]">
                      {ov.status === 'PARTIAL' ? `Partial (${ov.legalBalls}b)` : 'Done'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </DataTableContainer>
        </ChartCard>
      )}
    </div>
  );
}
