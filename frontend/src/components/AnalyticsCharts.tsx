import type {
  AnalyticsBoundaryBreakdown,
  AnalyticsInningsDto,
  AnalyticsMomentumPoint,
  AnalyticsOverPoint,
  AnalyticsPartnership,
  AnalyticsPhaseBreakdown,
  AnalyticsRunRatePoint,
  AnalyticsWicketEvent,
} from '../types/realtime';
import { Badge } from './ui';

const CHART_WIDTH = 560;
const CHART_HEIGHT = 220;
const PAD = { top: 20, right: 20, bottom: 32, left: 42 };
const PLOT_W = CHART_WIDTH - PAD.left - PAD.right;
const PLOT_H = CHART_HEIGHT - PAD.top - PAD.bottom;

function niceMax(value: number, step = 10): number {
  if (!Number.isFinite(value) || value <= 0) return step;
  return Math.ceil(value / step) * step;
}

/**
 * Pure responsive SVG Worm Chart comparing cumulative runs across innings.
 * Never interpolates future overs and never uses external chart libraries.
 */
export function RunsWormChart({
  innings,
  maxOvers,
}: {
  innings: ReadonlyArray<AnalyticsInningsDto>;
  maxOvers: number;
}) {
  const inn1 = innings.find((i) => i.inningsNumber === 1) ?? null;
  const inn2 = innings.find((i) => i.inningsNumber === 2) ?? null;
  const hasData = innings.some((i) => i.runsProgression.length > 1 || i.summary.runs > 0);

  if (!hasData) {
    return (
      <p className="py-6 text-center text-xs text-[var(--color-text-secondary)]">
        No deliveries recorded yet for runs progression.
      </p>
    );
  }

  const maxBalls = Math.max(
    1,
    maxOvers * 6,
    ...innings.map((i) => i.summary.legalBalls),
  );
  const maxRuns = niceMax(
    Math.max(20, ...innings.map((i) => i.summary.runs)),
    20,
  );

  const xScale = (legalBalls: number) => PAD.left + (Math.min(legalBalls, maxBalls) / maxBalls) * PLOT_W;
  const yScale = (runs: number) => PAD.top + PLOT_H - (Math.min(runs, maxRuns) / maxRuns) * PLOT_H;

  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((t) => Math.round(maxRuns * t));
  const overStep = maxOvers <= 6 ? 1 : maxOvers <= 10 ? 2 : 5;
  const xTicks: number[] = [];
  for (let ov = 0; ov <= maxOvers; ov += overStep) xTicks.push(ov);
  if (xTicks[xTicks.length - 1] !== maxOvers) xTicks.push(maxOvers);

  const buildPolyline = (inn: AnalyticsInningsDto) =>
    inn.runsProgression.map((p) => `${xScale(p.legalBalls).toFixed(1)},${yScale(p.runs).toFixed(1)}`).join(' ');

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-4 text-xs">
        {inn1 && (
          <span className="inline-flex items-center gap-1.5 text-[var(--color-text-primary)]">
            <span aria-hidden="true" className="h-2.5 w-2.5 rounded-full bg-[#1866DB]" />
            {inn1.battingTeam.code} (1st: {inn1.summary.runs}/{inn1.summary.wickets})
          </span>
        )}
        {inn2 && (
          <span className="inline-flex items-center gap-1.5 text-[var(--color-text-primary)]">
            <span aria-hidden="true" className="h-2.5 w-2.5 rounded-full bg-[#009270]" />
            {inn2.battingTeam.code} (2nd: {inn2.summary.runs}/{inn2.summary.wickets})
          </span>
        )}
        <span className="inline-flex items-center gap-1.5 text-[var(--color-text-secondary)]">
          <span aria-hidden="true" className="h-2 w-2 rounded-full bg-[#D32F2F]" />
          Wicket
        </span>
      </div>

      <svg
        viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
        role="img"
        aria-label="Cumulative runs progression worm chart"
        className="h-auto w-full"
      >
        <title>Runs Progression</title>
        <desc>
          Cumulative runs scored against legal overs bowled.
          {inn1 ? ` ${inn1.battingTeam.code}: ${inn1.summary.runs}/${inn1.summary.wickets}.` : ''}
          {inn2 ? ` ${inn2.battingTeam.code}: ${inn2.summary.runs}/${inn2.summary.wickets}.` : ''}
        </desc>

        {/* Horizontal gridlines */}
        {yTicks.map((tick) => {
          const y = yScale(tick);
          return (
            <g key={tick}>
              <line
                x1={PAD.left}
                x2={CHART_WIDTH - PAD.right}
                y1={y}
                y2={y}
                stroke="#E5E5E5"
                strokeWidth="1"
              />
              <text
                x={PAD.left - 8}
                y={y + 4}
                textAnchor="end"
                fill="#666666"
                fontSize="10"
              >
                {tick}
              </text>
            </g>
          );
        })}

        {/* X axis over labels */}
        {xTicks.map((ov) => {
          const x = xScale(ov * 6);
          return (
            <text
              key={ov}
              x={x}
              y={CHART_HEIGHT - 10}
              textAnchor="middle"
              fill="#666666"
              fontSize="10"
            >
              {ov}
            </text>
          );
        })}

        {inn1 && (
          <g>
            <polyline
              fill="none"
              stroke="#1866DB"
              strokeWidth="2.5"
              strokeLinejoin="round"
              strokeLinecap="round"
              points={buildPolyline(inn1)}
            />
            {inn1.runsProgression.flatMap((p) =>
              p.wicketMarkers.map((wm) => (
                <circle
                  key={`i1-${wm.seq}`}
                  cx={xScale(p.legalBalls)}
                  cy={yScale(p.runs)}
                  r="3.5"
                  fill="#D32F2F"
                  stroke="#FFFFFF"
                  strokeWidth="1"
                >
                  <title>{`W${wm.wicketNumber}: ${wm.batterName} (${wm.overNotation} ov, ${p.runs} runs)`}</title>
                </circle>
              )),
            )}
          </g>
        )}

        {inn2 && (
          <g>
            <polyline
              fill="none"
              stroke="#009270"
              strokeWidth="2.5"
              strokeLinejoin="round"
              strokeLinecap="round"
              points={buildPolyline(inn2)}
            />
            {inn2.runsProgression.flatMap((p) =>
              p.wicketMarkers.map((wm) => (
                <circle
                  key={`i2-${wm.seq}`}
                  cx={xScale(p.legalBalls)}
                  cy={yScale(p.runs)}
                  r="3.5"
                  fill="#D32F2F"
                  stroke="#FFFFFF"
                  strokeWidth="1"
                >
                  <title>{`W${wm.wicketNumber}: ${wm.batterName} (${wm.overNotation} ov, ${p.runs} runs)`}</title>
                </circle>
              )),
            )}
          </g>
        )}
      </svg>
    </div>
  );
}

/** Pure responsive SVG Over-by-Over Runs Bar Chart with wicket indicators. */
export function OverRunsBarChart({
  overs,
  teamCode,
}: {
  overs: ReadonlyArray<AnalyticsOverPoint>;
  teamCode: string;
}) {
  if (overs.length === 0) {
    return (
      <p className="py-6 text-center text-xs text-[var(--color-text-secondary)]">
        No overs bowled yet.
      </p>
    );
  }

  const maxRuns = niceMax(Math.max(10, ...overs.map((o) => o.totalRuns)), 6);
  const slotW = PLOT_W / Math.max(overs.length, 1);
  const barW = Math.max(6, Math.min(22, slotW * 0.68));
  const yScale = (runs: number) => PAD.top + PLOT_H - (runs / maxRuns) * PLOT_H;
  const yTicks = [0, 0.5, 1].map((t) => Math.round(maxRuns * t));

  return (
    <div className="space-y-2">
      <svg
        viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
        role="img"
        aria-label={`Runs per over bar chart for ${teamCode}`}
        className="h-auto w-full"
      >
        <title>{`Over-by-over runs for ${teamCode}`}</title>
        {yTicks.map((tick) => {
          const y = yScale(tick);
          return (
            <g key={tick}>
              <line
                x1={PAD.left}
                x2={CHART_WIDTH - PAD.right}
                y1={y}
                y2={y}
                stroke="#E5E5E5"
                strokeWidth="1"
              />
              <text x={PAD.left - 8} y={y + 4} textAnchor="end" fill="#666666" fontSize="10">
                {tick}
              </text>
            </g>
          );
        })}

        {overs.map((ov, idx) => {
          const cx = PAD.left + idx * slotW + slotW / 2;
          const x = cx - barW / 2;
          const y = yScale(ov.totalRuns);
          const h = Math.max(2, PAD.top + PLOT_H - y);
          const fill =
            ov.status === 'PARTIAL'
              ? '#1866DB'
              : ov.totalRuns >= 12
                ? '#009270'
                : ov.totalRuns <= 4
                  ? '#999999'
                  : '#00795C';
          return (
            <g key={ov.overNumber}>
              <rect x={x} y={y} width={barW} height={h} rx="3" fill={fill}>
                <title>{`Over ${ov.overNumber} (${ov.status}): ${ov.totalRuns} runs, ${ov.wickets} wkts, ${ov.legalBalls} legal balls`}</title>
              </rect>
              {ov.wickets > 0 && (
                <circle cx={cx} cy={Math.max(8, y - 6)} r="3.2" fill="#D32F2F" />
              )}
              <text
                x={cx}
                y={CHART_HEIGHT - 10}
                textAnchor="middle"
                fill="#666666"
                fontSize="9.5"
              >
                {ov.overNumber}
              </text>
            </g>
          );
        })}
      </svg>

      <p className="text-[11px] text-[var(--color-text-secondary)]">
        Blue bar = current partial over · Red dot = wicket(s) in over · Hover or inspect table below for exact counts.
      </p>
    </div>
  );
}

/** Pure SVG Run-Rate Progression chart (CRR vs RRR in chases). */
export function RunRateChart({
  points,
  hasTarget,
}: {
  points: ReadonlyArray<AnalyticsRunRatePoint>;
  hasTarget: boolean;
}) {
  const valid = points.filter((p) => p.runRate !== null);
  if (valid.length === 0) {
    return (
      <p className="py-6 text-center text-xs text-[var(--color-text-secondary)]">
        Run-rate trend appears after the first legal delivery.
      </p>
    );
  }

  const maxVal = niceMax(
    Math.max(
      12,
      ...valid.map((p) => Math.max(p.runRate ?? 0, hasTarget ? (p.requiredRunRate ?? 0) : 0)),
    ),
    4,
  );
  const maxOver = Math.max(1, valid[valid.length - 1]!.overNumber);
  const xScale = (ov: number) =>
    valid.length === 1
      ? PAD.left + PLOT_W / 2
      : PAD.left + ((ov - 1) / Math.max(1, maxOver - 1)) * PLOT_W;
  const yScale = (rr: number) => PAD.top + PLOT_H - (Math.min(rr, maxVal) / maxVal) * PLOT_H;
  const yTicks = [0, 0.5, 1].map((t) => Math.round(maxVal * t));

  const crrPoints = valid
    .map((p) => `${xScale(p.overNumber).toFixed(1)},${yScale(p.runRate!).toFixed(1)}`)
    .join(' ');
  const rrrPoints = hasTarget
    ? valid
        .filter((p) => p.requiredRunRate !== null)
        .map((p) => `${xScale(p.overNumber).toFixed(1)},${yScale(p.requiredRunRate!).toFixed(1)}`)
        .join(' ')
    : '';

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center gap-4 text-xs">
        <span className="inline-flex items-center gap-1.5 text-[var(--color-text-primary)]">
          <span aria-hidden="true" className="h-2.5 w-2.5 rounded-full bg-[#22C55E]" />
          Current Run Rate (CRR)
        </span>
        {hasTarget && (
          <span className="inline-flex items-center gap-1.5 text-[var(--color-text-primary)]">
            <span aria-hidden="true" className="h-2.5 w-2.5 rounded-full bg-[#D97706]" />
            Required Run Rate (RRR)
          </span>
        )}
      </div>

      <svg
        viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
        role="img"
        aria-label="Run rate progression chart"
        className="h-auto w-full"
      >
        {yTicks.map((tick) => {
          const y = yScale(tick);
          return (
            <g key={tick}>
              <line x1={PAD.left} x2={CHART_WIDTH - PAD.right} y1={y} y2={y} stroke="#E5E5E5" />
              <text x={PAD.left - 8} y={y + 4} textAnchor="end" fill="#666666" fontSize="10">
                {tick}
              </text>
            </g>
          );
        })}

        {valid.length > 1 && (
          <polyline fill="none" stroke="#009270" strokeWidth="2.4" points={crrPoints} />
        )}
        {valid.map((p) => (
          <circle
            key={`crr-${p.overNumber}`}
            cx={xScale(p.overNumber)}
            cy={yScale(p.runRate!)}
            r="3"
            fill="#009270"
          >
            <title>{`Over ${p.overNumber}: CRR ${p.runRate!.toFixed(2)}`}</title>
          </circle>
        ))}

        {rrrPoints && valid.length > 1 && (
          <polyline
            fill="none"
            stroke="#D97706"
            strokeWidth="2"
            strokeDasharray="5 4"
            points={rrrPoints}
          />
        )}

        {valid.map((p) => (
          <text
            key={`lbl-${p.overNumber}`}
            x={xScale(p.overNumber)}
            y={CHART_HEIGHT - 10}
            textAnchor="middle"
            fill="#666666"
            fontSize="9.5"
          >
            {p.overNumber}
          </text>
        ))}
      </svg>
    </div>
  );
}

/** Transparent rolling 3-over scoring trend (explicitly NOT win probability). */
export function MomentumTrendList({
  momentum,
}: {
  momentum: ReadonlyArray<AnalyticsMomentumPoint>;
}) {
  if (momentum.length === 0) {
    return (
      <p className="py-4 text-center text-xs text-[var(--color-text-secondary)]">
        Scoring trend populates once overs are played.
      </p>
    );
  }
  const recent = momentum.slice(-6);
  const maxRate = Math.max(12, ...recent.map((m) => m.rollingRunRate ?? 0));

  return (
    <div className="space-y-2.5">
      {recent.map((m) => {
        const rate = m.rollingRunRate ?? 0;
        const pct = Math.min(100, Math.round((rate / maxRate) * 100));
        return (
          <div key={m.overNumber} className="space-y-1">
            <div className="flex items-center justify-between gap-2 text-xs tabular-nums">
              <span className="font-medium text-[var(--color-text-primary)]">
                Over {m.overNumber}{' '}
                <span className="text-[11px] text-[var(--color-text-secondary)]">
                  (win {m.windowStartOver}–{m.windowEndOver}: {m.windowRuns}r / {m.windowLegalBalls}b)
                </span>
              </span>
              <span className="flex items-center gap-2">
                {m.wicketsInOver > 0 && (
                  <Badge tone="red">{m.wicketsInOver}W</Badge>
                )}
                <span className="font-mono font-semibold text-[var(--color-accent-primary-text)]">
                  {m.rollingRunRate !== null ? m.rollingRunRate.toFixed(2) : '—'} rpo
                </span>
              </span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-[var(--color-bg-surface)]">
              <div
                className="h-full rounded-full bg-[var(--color-accent-primary)] transition-[width] duration-200"
                style={{ width: `${pct}%` }}
              />
            </div>
          </div>
        );
      })}
      <p className="pt-1 text-[11px] text-[var(--color-text-secondary)]">
        Formula: rolling 3-over run rate = (window runs × 6) ÷ window legal balls. Not win probability.
      </p>
    </div>
  );
}

export function PartnershipsView({
  partnerships,
}: {
  partnerships: ReadonlyArray<AnalyticsPartnership>;
}) {
  if (partnerships.length === 0) {
    return (
      <p className="py-4 text-center text-xs text-[var(--color-text-secondary)]">
        No partnerships recorded yet.
      </p>
    );
  }
  const maxRuns = Math.max(10, ...partnerships.map((p) => p.runs));

  return (
    <div className="space-y-3">
      {partnerships.map((p) => {
        const pct = Math.max(2, Math.round((p.runs / maxRuns) * 100));
        return (
          <div key={p.order} className="kb-card-muted p-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-[var(--color-text-primary)]">
                #{p.order} · {p.batterA.name} &amp; {p.batterB.name}
              </span>
              <span className="flex items-center gap-2 tabular-nums">
                {p.status === 'ACTIVE' && <Badge tone="emerald">Active</Badge>}
                <strong className="font-mono text-[var(--color-text-primary)]">
                  {p.runs} ({p.legalBalls}b)
                </strong>
              </span>
            </div>
            <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-[var(--color-bg-surface)]">
              <div
                className={`h-full rounded-full ${
                  p.status === 'ACTIVE' ? 'bg-[#009270]' : 'bg-[#1866DB]'
                }`}
                style={{ width: `${pct}%` }}
              />
            </div>
            <p className="mt-1 text-[11px] text-[var(--color-text-secondary)] tabular-nums">
              {p.startScore} → {p.endScore}
              {p.dismissedBatterName ? ` · Ended by W${p.wicketNumber ?? ''} (${p.dismissedBatterName})` : ''}
            </p>
          </div>
        );
      })}
    </div>
  );
}

export function PhaseBreakdownGrid({
  phases,
}: {
  phases: ReadonlyArray<AnalyticsPhaseBreakdown>;
}) {
  if (phases.length === 0) {
    return (
      <p className="py-4 text-center text-xs text-[var(--color-text-secondary)]">
        No phases played yet.
      </p>
    );
  }
  return (
    <div className="grid gap-3 sm:grid-cols-3">
      {phases.map((ph) => (
        <div key={ph.phase} className="kb-card-muted p-3.5">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-semibold text-[var(--color-text-primary)]">{ph.label}</p>
            <Badge tone={ph.status === 'COMPLETED' ? 'slate' : 'sky'}>
              Ov {ph.overRange}
            </Badge>
          </div>
          <p className="mt-2 font-[var(--font-score)] text-3xl font-bold text-[var(--color-text-primary)] tabular-nums">
            {ph.runs}/{ph.wickets}
          </p>
          <p className="mt-1 text-[11px] text-[var(--color-text-secondary)] tabular-nums">
            {ph.overs} ov · RR {ph.runRate !== null ? ph.runRate.toFixed(2) : '—'}
          </p>
        </div>
      ))}
    </div>
  );
}

export function BoundaryBreakdownBar({
  boundaries,
}: {
  boundaries: AnalyticsBoundaryBreakdown;
}) {
  const total = Math.max(1, boundaries.totalRuns);
  const bPct = Math.round((boundaries.boundaryRuns / total) * 100);
  const nbPct = Math.round((boundaries.nonBoundaryRuns / total) * 100);
  const exPct = Math.max(0, 100 - bPct - nbPct);

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div className="kb-card-muted p-3">
          <p className="kb-label">Fours (4s)</p>
          <p className="mt-1 font-[var(--font-score)] text-2xl font-bold text-[#006B52] tabular-nums">
            {boundaries.fours}
          </p>
        </div>
        <div className="kb-card-muted p-3">
          <p className="kb-label">Sixes (6s)</p>
          <p className="mt-1 font-[var(--font-score)] text-2xl font-bold text-[#6D28D9] tabular-nums">
            {boundaries.sixes}
          </p>
        </div>
        <div className="kb-card-muted p-3">
          <p className="kb-label">Boundary Runs</p>
          <p className="mt-1 font-[var(--font-score)] text-2xl font-bold text-[var(--color-text-primary)] tabular-nums">
            {boundaries.boundaryRuns}
          </p>
        </div>
        <div className="kb-card-muted p-3">
          <p className="kb-label">Extras</p>
          <p className="mt-1 font-[var(--font-score)] text-2xl font-bold text-[var(--color-accent-predict-text)] tabular-nums">
            {boundaries.extrasTotal}
          </p>
        </div>
      </div>

      {boundaries.totalRuns > 0 && (
        <div className="space-y-1.5">
          <div
            role="img"
            aria-label={`Run mix: ${boundaries.boundaryRuns} boundary runs, ${boundaries.nonBoundaryRuns} running runs, ${boundaries.extrasTotal} extras`}
            className="flex h-3 w-full overflow-hidden rounded-full bg-[var(--color-bg-surface)]"
          >
            <div className="h-full bg-[#009270]" style={{ width: `${bPct}%` }} />
            <div className="h-full bg-[#1866DB]" style={{ width: `${nbPct}%` }} />
            <div className="h-full bg-[#D97706]" style={{ width: `${exPct}%` }} />
          </div>
          <div className="flex flex-wrap gap-4 text-[11px] text-[var(--color-text-secondary)] tabular-nums">
            <span className="inline-flex items-center gap-1.5">
              <span aria-hidden="true" className="h-2 w-2 rounded-full bg-[#009270]" />
              Boundaries: {boundaries.boundaryRuns} ({bPct}%)
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span aria-hidden="true" className="h-2 w-2 rounded-full bg-[#1866DB]" />
              Running: {boundaries.nonBoundaryRuns} ({nbPct}%)
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span aria-hidden="true" className="h-2 w-2 rounded-full bg-[#D97706]" />
              Extras: {boundaries.extrasTotal} ({exPct}%)
            </span>
          </div>
        </div>
      )}
    </div>
  );
}

export function WicketTimelineList({
  wickets,
}: {
  wickets: ReadonlyArray<AnalyticsWicketEvent>;
}) {
  if (wickets.length === 0) {
    return (
      <p className="py-4 text-center text-xs text-[var(--color-text-secondary)]">
        No wickets fallen in this innings.
      </p>
    );
  }
  return (
    <ol className="space-y-2">
      {wickets.map((w) => (
        <li
          key={w.seq}
          className="kb-card-muted flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-xs"
        >
          <div className="min-w-0">
            <span className="font-mono font-bold text-[#B71C1C] tabular-nums">
              W{w.wicketNumber} · {w.scoreRunsAfter}/{w.scoreWicketsAfter}
            </span>
            <span className="ml-2 font-semibold text-[var(--color-text-primary)]">
              {w.batterName}
            </span>
            <span className="ml-2 text-[var(--color-text-secondary)]">{w.dismissal}</span>
          </div>
          <span className="font-mono text-[11px] text-[var(--color-text-secondary)] tabular-nums">
            {w.overNotation} ov
          </span>
        </li>
      ))}
    </ol>
  );
}
