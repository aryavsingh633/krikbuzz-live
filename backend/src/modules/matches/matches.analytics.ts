import type { ExtraType, PrismaClient, WicketType } from '../../generated/prisma/client.js';
import { AppError } from '../../utils/errors.js';
import {
  calculateCurrentRunRate,
  calculateRequiredRunRate,
  formatOvers,
  getRemainingLegalBalls,
  getRunsRequiredToWin,
  roundRate,
  toSafeSeqNumber,
} from '../scoring/index.js';

export type T20PhaseKey = 'POWERPLAY' | 'MIDDLE' | 'DEATH';

export interface AnalyticsTeamRef {
  code: string;
  name: string;
}

export interface AnalyticsWicketMarker {
  seq: number;
  wicketNumber: number;
  batterName: string;
  wicketType: WicketType | null;
  overNotation: string;
}

export interface AnalyticsRunsPoint {
  legalBalls: number;
  overs: string;
  runs: number;
  wickets: number;
  runRate: number | null;
  seq: number | null;
  wicketMarkers: AnalyticsWicketMarker[];
}

export interface AnalyticsOverPoint {
  overNumber: number;
  totalRuns: number;
  batterRuns: number;
  extras: number;
  wickets: number;
  legalBalls: number;
  fours: number;
  sixes: number;
  status: 'COMPLETED' | 'PARTIAL';
}

export interface AnalyticsRunRatePoint {
  overNumber: number;
  overs: string;
  legalBalls: number;
  cumulativeRuns: number;
  runRate: number | null;
  requiredRunRate: number | null;
}

export interface AnalyticsPartnership {
  order: number;
  batterA: { playerId: string; name: string };
  batterB: { playerId: string; name: string };
  runs: number;
  legalBalls: number;
  status: 'ACTIVE' | 'COMPLETED';
  startScore: number;
  endScore: number;
  wicketNumber: number | null;
  dismissedBatterName: string | null;
}

export interface AnalyticsPhaseBreakdown {
  phase: T20PhaseKey;
  label: string;
  overRange: string;
  runs: number;
  wickets: number;
  legalBalls: number;
  overs: string;
  runRate: number | null;
  status: 'COMPLETED' | 'IN_PROGRESS';
}

export interface AnalyticsBoundaryBreakdown {
  fours: number;
  sixes: number;
  boundaryRuns: number;
  nonBoundaryRuns: number;
  extrasTotal: number;
  totalRuns: number;
}

export interface AnalyticsWicketEvent {
  wicketNumber: number;
  seq: number;
  overNumber: number;
  overNotation: string;
  batterId: string;
  batterName: string;
  bowlerId: string;
  bowlerName: string;
  wicketType: WicketType | null;
  dismissal: string;
  bowlerCredited: boolean;
  scoreRunsAfter: number;
  scoreWicketsAfter: number;
}

export interface AnalyticsMomentumPoint {
  overNumber: number;
  windowStartOver: number;
  windowEndOver: number;
  windowRuns: number;
  windowLegalBalls: number;
  rollingRunRate: number | null;
  wicketsInOver: number;
}

export interface AnalyticsInningsDto {
  inningsNumber: number;
  status: 'LIVE' | 'COMPLETED';
  battingTeam: AnalyticsTeamRef;
  bowlingTeam: AnalyticsTeamRef;
  summary: {
    runs: number;
    wickets: number;
    legalBalls: number;
    remainingLegalBalls: number;
    overs: string;
    runRate: number | null;
    target: number | null;
    runsRequired: number | null;
    requiredRunRate: number | null;
    extras: {
      total: number;
      wides: number;
      noBalls: number;
      byes: number;
      legByes: number;
    };
    fours: number;
    sixes: number;
  };
  activeContext: {
    strikerId: string | null;
    nonStrikerId: string | null;
    currentBowlerId: string | null;
  };
  didNotBat: Array<{ playerId: string; name: string; battingOrder: number }>;
  bowlerExtras: Array<{ playerId: string; wides: number; noBalls: number }>;
  runsProgression: AnalyticsRunsPoint[];
  overs: AnalyticsOverPoint[];
  runRateProgression: AnalyticsRunRatePoint[];
  partnerships: AnalyticsPartnership[];
  phases: AnalyticsPhaseBreakdown[];
  boundaries: AnalyticsBoundaryBreakdown;
  wickets: AnalyticsWicketEvent[];
  momentum: AnalyticsMomentumPoint[];
}

export interface AnalyticsCycleOption {
  cycleNumber: number;
  status: 'LIVE' | 'COMPLETED';
  resultSummary: string | null;
}

export interface MatchAnalyticsDto {
  matchId: string;
  title: string;
  isSimulated: boolean;
  maxOvers: number;
  cycleNumber: number;
  cycleStatus: 'LIVE' | 'COMPLETED';
  isCurrentCycle: boolean;
  resultSummary: string | null;
  lastIncludedSeq: number;
  snapshotAt: string;
  teamA: AnalyticsTeamRef;
  teamB: AnalyticsTeamRef;
  availableCycles: AnalyticsCycleOption[];
  momentumFormula: string;
  innings: AnalyticsInningsDto[];
}

export interface AnalyticsDeliveryRow {
  innings_id: string;
  seq: bigint;
  over_number: number;
  is_legal: boolean;
  batter_id: string;
  batter_name: string;
  non_striker_id: string;
  non_striker_name: string;
  bowler_id: string;
  bowler_name: string;
  batting_runs: number;
  extra_type: ExtraType;
  extra_runs: number;
  wide_runs: number;
  no_ball_runs: number;
  total_runs: number;
  is_boundary: boolean;
  is_wicket: boolean;
  wicket_type: WicketType | null;
  dismissed_player_id: string | null;
  dismissed_player_name: string | null;
  score_runs_after: number;
  score_wickets_after: number;
  legal_balls_after: number;
}

export interface AnalyticsInningsRow {
  id: string;
  innings_number: number;
  status: 'LIVE' | 'COMPLETED';
  batting_team_id: string;
  batting_team_code: string;
  batting_team_name: string;
  bowling_team_code: string;
  bowling_team_name: string;
  total_runs: number;
  wickets: number;
  legal_balls: number;
  target_runs: number | null;
  extras_total: number;
  wides: number;
  no_balls: number;
  byes: number;
  leg_byes: number;
  striker_id: string | null;
  non_striker_id: string | null;
  current_bowler_id: string | null;
}

export interface AnalyticsPlayerRow {
  id: string;
  team_id: string;
  name: string;
  batting_order: number;
}

interface AnalyticsMatchRow {
  id: string;
  title: string;
  is_simulated: boolean;
  max_overs: number;
  last_seq: bigint;
  current_cycle_id: string | null;
  team_a_id: string;
  team_a_code: string;
  team_a_name: string;
  team_b_id: string;
  team_b_code: string;
  team_b_name: string;
}

interface AnalyticsCycleRow {
  id: string;
  cycle_number: number;
  status: 'LIVE' | 'COMPLETED';
  result_summary: string | null;
}

const MOMENTUM_WINDOW_OVERS = 3;
const MAX_AVAILABLE_CYCLES = 50;

const PHASE_DEFS: ReadonlyArray<{
  phase: T20PhaseKey;
  label: string;
  startOver: number;
  endOver: number;
  overRange: string;
}> = [
  { phase: 'POWERPLAY', label: 'Powerplay', startOver: 1, endOver: 6, overRange: '1–6' },
  { phase: 'MIDDLE', label: 'Middle', startOver: 7, endOver: 15, overRange: '7–15' },
  { phase: 'DEATH', label: 'Death', startOver: 16, endOver: 20, overRange: '16–20' },
];

function formatDismissal(wicketType: WicketType | null, bowlerName: string): string {
  switch (wicketType) {
    case 'BOWLED':
      return `b ${bowlerName}`;
    case 'CAUGHT':
      return `caught (b ${bowlerName})`;
    case 'LBW':
      return `lbw b ${bowlerName}`;
    case 'STUMPED':
      return `stumped (b ${bowlerName})`;
    case 'HIT_WICKET':
      return `hit wicket b ${bowlerName}`;
    case 'RUN_OUT':
      return 'run out';
    default:
      return 'out';
  }
}

function getPhaseForOver(overNumber: number): T20PhaseKey {
  if (overNumber <= 6) return 'POWERPLAY';
  if (overNumber <= 15) return 'MIDDLE';
  return 'DEATH';
}

function canonicalPairKey(a: string, b: string): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

/**
 * Pure authoritative innings analytics builder.
 * Computes runs progression, over-by-over breakdown, run-rate progression, partnerships,
 * T20 phases, boundary mix, wicket timeline, and rolling 3-over scoring trend exclusively
 * from persisted delivery rows — zero decimal-over math and zero win probability.
 */
export function buildInningsAnalytics(params: {
  innings: AnalyticsInningsRow;
  deliveries: ReadonlyArray<AnalyticsDeliveryRow>;
  battingSquad: ReadonlyArray<AnalyticsPlayerRow>;
  maxOvers: number;
}): AnalyticsInningsDto {
  const { innings: inn, deliveries, battingSquad, maxOvers } = params;
  const maxLegalBalls = maxOvers * 6;
  const remainingLegalBalls = getRemainingLegalBalls(inn.legal_balls, maxOvers);
  const runsRequired =
    inn.innings_number === 2 ? getRunsRequiredToWin(inn.total_runs, inn.target_runs) : null;

  // Bowler extras & batted-player tracking
  const battedPlayerIds = new Set<string>();
  const bowlerExtrasMap = new Map<string, { wides: number; noBalls: number }>();

  let fours = 0;
  let sixes = 0;
  let boundaryRuns = 0;

  // Runs progression starts at (0, 0). Illegal deliveries add runs/wickets to the latest point
  // so final progression totals always reconcile with persisted innings totals.
  const runsProgression: AnalyticsRunsPoint[] = [
    {
      legalBalls: 0,
      overs: '0.0',
      runs: 0,
      wickets: 0,
      runRate: null,
      seq: null,
      wicketMarkers: [],
    },
  ];

  // Over-by-over buckets
  const overMap = new Map<
    number,
    {
      overNumber: number;
      totalRuns: number;
      batterRuns: number;
      extras: number;
      wickets: number;
      legalBalls: number;
      fours: number;
      sixes: number;
      cumRunsAfter: number;
      cumLegalBallsAfter: number;
    }
  >();

  // Wicket timeline
  const wickets: AnalyticsWicketEvent[] = [];

  // Partnership reconstruction: sorted pair key keeps a partnership intact across strike rotation
  // and cleanly handles non-striker run-outs and wickets on illegal deliveries.
  type PartnershipAccumulator = {
    pairKey: string;
    order: number;
    batterA: { playerId: string; name: string };
    batterB: { playerId: string; name: string };
    runs: number;
    legalBalls: number;
    startScore: number;
    endScore: number;
    wicketNumber: number | null;
    dismissedBatterName: string | null;
    closed: boolean;
  };
  const partnerships: PartnershipAccumulator[] = [];
  let activePartnership: PartnershipAccumulator | null = null;

  for (const d of deliveries) {
    battedPlayerIds.add(d.batter_id);
    battedPlayerIds.add(d.non_striker_id);
    if (d.dismissed_player_id) battedPlayerIds.add(d.dismissed_player_id);

    // Bowler wides/no-balls tracking
    if (d.wide_runs > 0 || d.no_ball_runs > 0) {
      const existing = bowlerExtrasMap.get(d.bowler_id) ?? { wides: 0, noBalls: 0 };
      if (d.extra_type === 'WIDE') existing.wides += 1;
      if (d.extra_type === 'NO_BALL') existing.noBalls += 1;
      bowlerExtrasMap.set(d.bowler_id, existing);
    }

    // Strict persisted boundary classification: 4lb / 4b never count as batter boundaries.
    if (d.is_boundary && d.batting_runs === 4) {
      fours += 1;
      boundaryRuns += 4;
    } else if (d.is_boundary && d.batting_runs === 6) {
      sixes += 1;
      boundaryRuns += 6;
    }

    const seqNum = toSafeSeqNumber(d.seq);
    const overNotation = formatOvers(d.legal_balls_after);
    const wicketMarker: AnalyticsWicketMarker | null = d.is_wicket
      ? {
          seq: seqNum,
          wicketNumber: d.score_wickets_after,
          batterName: d.dismissed_player_name ?? d.batter_name,
          wicketType: d.wicket_type,
          overNotation,
        }
      : null;

    if (d.is_legal) {
      runsProgression.push({
        legalBalls: d.legal_balls_after,
        overs: overNotation,
        runs: d.score_runs_after,
        wickets: d.score_wickets_after,
        runRate: roundRate(calculateCurrentRunRate(d.score_runs_after, d.legal_balls_after)),
        seq: seqNum,
        wicketMarkers: wicketMarker ? [wicketMarker] : [],
      });
    } else {
      const tail = runsProgression[runsProgression.length - 1]!;
      tail.runs = d.score_runs_after;
      tail.wickets = d.score_wickets_after;
      tail.seq = seqNum;
      tail.runRate = roundRate(calculateCurrentRunRate(d.score_runs_after, tail.legalBalls));
      if (wicketMarker) tail.wicketMarkers.push(wicketMarker);
    }

    // Over-by-over accumulator
    let ov = overMap.get(d.over_number);
    if (!ov) {
      ov = {
        overNumber: d.over_number,
        totalRuns: 0,
        batterRuns: 0,
        extras: 0,
        wickets: 0,
        legalBalls: 0,
        fours: 0,
        sixes: 0,
        cumRunsAfter: d.score_runs_after,
        cumLegalBallsAfter: d.legal_balls_after,
      };
      overMap.set(d.over_number, ov);
    }
    ov.totalRuns += d.total_runs;
    ov.batterRuns += d.batting_runs;
    ov.extras += d.extra_runs;
    if (d.is_wicket) ov.wickets += 1;
    if (d.is_legal) ov.legalBalls += 1;
    if (d.is_boundary && d.batting_runs === 4) ov.fours += 1;
    if (d.is_boundary && d.batting_runs === 6) ov.sixes += 1;
    ov.cumRunsAfter = d.score_runs_after;
    ov.cumLegalBallsAfter = d.legal_balls_after;

    // Wicket timeline entry
    if (d.is_wicket) {
      wickets.push({
        wicketNumber: d.score_wickets_after,
        seq: seqNum,
        overNumber: d.over_number,
        overNotation,
        batterId: d.dismissed_player_id ?? d.batter_id,
        batterName: d.dismissed_player_name ?? d.batter_name,
        bowlerId: d.bowler_id,
        bowlerName: d.bowler_name,
        wicketType: d.wicket_type,
        dismissal: formatDismissal(d.wicket_type, d.bowler_name),
        bowlerCredited: d.wicket_type !== 'RUN_OUT',
        scoreRunsAfter: d.score_runs_after,
        scoreWicketsAfter: d.score_wickets_after,
      });
    }

    // Partnership update
    const pairKey = canonicalPairKey(d.batter_id, d.non_striker_id);
    if (!activePartnership || activePartnership.closed || activePartnership.pairKey !== pairKey) {
      const startScore = d.score_runs_after - d.total_runs;
      const [first, second] =
        d.batter_id < d.non_striker_id
          ? [
              { playerId: d.batter_id, name: d.batter_name },
              { playerId: d.non_striker_id, name: d.non_striker_name },
            ]
          : [
              { playerId: d.non_striker_id, name: d.non_striker_name },
              { playerId: d.batter_id, name: d.batter_name },
            ];
      activePartnership = {
        pairKey,
        order: partnerships.length + 1,
        batterA: first,
        batterB: second,
        runs: 0,
        legalBalls: 0,
        startScore,
        endScore: startScore,
        wicketNumber: null,
        dismissedBatterName: null,
        closed: false,
      };
      partnerships.push(activePartnership);
    }

    activePartnership.runs += d.total_runs;
    if (d.is_legal) activePartnership.legalBalls += 1;
    activePartnership.endScore = d.score_runs_after;

    if (d.is_wicket) {
      activePartnership.closed = true;
      activePartnership.wicketNumber = d.score_wickets_after;
      activePartnership.dismissedBatterName = d.dismissed_player_name ?? d.batter_name;
    }
  }

  // Finalize overs array, run-rate progression, phase breakdown & rolling 3-over momentum
  const sortedOvers = [...overMap.values()].sort((a, b) => a.overNumber - b.overNumber);

  const overs: AnalyticsOverPoint[] = sortedOvers.map((ov) => ({
    overNumber: ov.overNumber,
    totalRuns: ov.totalRuns,
    batterRuns: ov.batterRuns,
    extras: ov.extras,
    wickets: ov.wickets,
    legalBalls: ov.legalBalls,
    fours: ov.fours,
    sixes: ov.sixes,
    status: ov.legalBalls >= 6 ? 'COMPLETED' : 'PARTIAL',
  }));

  const runRateProgression: AnalyticsRunRatePoint[] = sortedOvers.map((ov) => {
    const remBalls = Math.max(0, maxLegalBalls - ov.cumLegalBallsAfter);
    return {
      overNumber: ov.overNumber,
      overs: formatOvers(ov.cumLegalBallsAfter),
      legalBalls: ov.cumLegalBallsAfter,
      cumulativeRuns: ov.cumRunsAfter,
      runRate: roundRate(calculateCurrentRunRate(ov.cumRunsAfter, ov.cumLegalBallsAfter)),
      requiredRunRate:
        inn.innings_number === 2
          ? roundRate(calculateRequiredRunRate(ov.cumRunsAfter, inn.target_runs, remBalls))
          : null,
    };
  });

  // T20 phases — omit completely unplayed phases.
  const phaseBuckets = new Map<
    T20PhaseKey,
    { runs: number; wickets: number; legalBalls: number; touched: boolean }
  >();
  for (const ov of sortedOvers) {
    const key = getPhaseForOver(ov.overNumber);
    const b = phaseBuckets.get(key) ?? { runs: 0, wickets: 0, legalBalls: 0, touched: false };
    b.runs += ov.totalRuns;
    b.wickets += ov.wickets;
    b.legalBalls += ov.legalBalls;
    b.touched = true;
    phaseBuckets.set(key, b);
  }
  const phases: AnalyticsPhaseBreakdown[] = PHASE_DEFS.filter(
    (def) => phaseBuckets.get(def.phase)?.touched,
  ).map((def) => {
    const b = phaseBuckets.get(def.phase)!;
    const expectedBalls = (def.endOver - def.startOver + 1) * 6;
    const completed = inn.status === 'COMPLETED' || b.legalBalls >= expectedBalls;
    return {
      phase: def.phase,
      label: def.label,
      overRange: def.overRange,
      runs: b.runs,
      wickets: b.wickets,
      legalBalls: b.legalBalls,
      overs: formatOvers(b.legalBalls),
      runRate: roundRate(calculateCurrentRunRate(b.runs, b.legalBalls)),
      status: completed ? 'COMPLETED' : 'IN_PROGRESS',
    };
  });

  // Transparent rolling 3-over scoring trend (NOT win probability).
  const momentum: AnalyticsMomentumPoint[] = sortedOvers.map((ov, idx) => {
    const startIdx = Math.max(0, idx - (MOMENTUM_WINDOW_OVERS - 1));
    let windowRuns = 0;
    let windowLegalBalls = 0;
    for (let i = startIdx; i <= idx; i += 1) {
      windowRuns += sortedOvers[i]!.totalRuns;
      windowLegalBalls += sortedOvers[i]!.legalBalls;
    }
    return {
      overNumber: ov.overNumber,
      windowStartOver: sortedOvers[startIdx]!.overNumber,
      windowEndOver: ov.overNumber,
      windowRuns,
      windowLegalBalls,
      rollingRunRate: roundRate(calculateCurrentRunRate(windowRuns, windowLegalBalls)),
      wicketsInOver: ov.wickets,
    };
  });

  const partnershipDtos: AnalyticsPartnership[] = partnerships.map((p, idx) => ({
    order: p.order,
    batterA: p.batterA,
    batterB: p.batterB,
    runs: p.runs,
    legalBalls: p.legalBalls,
    status:
      p.closed || inn.status === 'COMPLETED' || idx < partnerships.length - 1
        ? 'COMPLETED'
        : 'ACTIVE',
    startScore: p.startScore,
    endScore: p.endScore,
    wicketNumber: p.wicketNumber,
    dismissedBatterName: p.dismissedBatterName,
  }));

  const didNotBat = [...battingSquad]
    .filter((p) => !battedPlayerIds.has(p.id))
    .sort((a, b) => a.batting_order - b.batting_order)
    .map((p) => ({ playerId: p.id, name: p.name, battingOrder: p.batting_order }));

  const bowlerExtras = [...bowlerExtrasMap.entries()].map(([playerId, counts]) => ({
    playerId,
    wides: counts.wides,
    noBalls: counts.noBalls,
  }));

  const nonBoundaryRuns = Math.max(0, inn.total_runs - boundaryRuns - inn.extras_total);

  return {
    inningsNumber: inn.innings_number,
    status: inn.status,
    battingTeam: { code: inn.batting_team_code, name: inn.batting_team_name },
    bowlingTeam: { code: inn.bowling_team_code, name: inn.bowling_team_name },
    summary: {
      runs: inn.total_runs,
      wickets: inn.wickets,
      legalBalls: inn.legal_balls,
      remainingLegalBalls,
      overs: formatOvers(inn.legal_balls),
      runRate: roundRate(calculateCurrentRunRate(inn.total_runs, inn.legal_balls)),
      target: inn.target_runs,
      runsRequired,
      requiredRunRate:
        inn.innings_number === 2
          ? roundRate(
              calculateRequiredRunRate(inn.total_runs, inn.target_runs, remainingLegalBalls),
            )
          : null,
      extras: {
        total: inn.extras_total,
        wides: inn.wides,
        noBalls: inn.no_balls,
        byes: inn.byes,
        legByes: inn.leg_byes,
      },
      fours,
      sixes,
    },
    activeContext: {
      strikerId: inn.striker_id,
      nonStrikerId: inn.non_striker_id,
      currentBowlerId: inn.current_bowler_id,
    },
    didNotBat,
    bowlerExtras,
    runsProgression,
    overs,
    runRateProgression,
    partnerships: partnershipDtos,
    phases,
    boundaries: {
      fours,
      sixes,
      boundaryRuns,
      nonBoundaryRuns,
      extrasTotal: inn.extras_total,
      totalRuns: inn.total_runs,
    },
    wickets,
    momentum,
  };
}

/**
 * Loads one consistent REPEATABLE READ analytics snapshot for a single match cycle.
 * - Never locks the simulator's `matches` row.
 * - Filters `ball_deliveries` by `(innings_id, match_cycle_id)` so PostgreSQL uses the existing
 *   composite index instead of scanning historical simulator cycles.
 */
export async function getMatchAnalytics(
  prisma: PrismaClient,
  matchId: string,
  requestedCycleNumber?: number,
): Promise<MatchAnalyticsDto> {
  const result = await prisma.$transaction(
    async (tx) => {
      const matchRows = await tx.$queryRaw<AnalyticsMatchRow[]>`
        SELECT
          m.id,
          m.title,
          m.is_simulated,
          m.max_overs,
          m.last_seq,
          m.current_cycle_id,
          ta.id AS team_a_id,
          ta.code AS team_a_code,
          ta.name AS team_a_name,
          tb.id AS team_b_id,
          tb.code AS team_b_code,
          tb.name AS team_b_name
        FROM matches m
        JOIN teams ta ON ta.id = m.team_a_id
        JOIN teams tb ON tb.id = m.team_b_id
        WHERE m.id = ${matchId}
        LIMIT 1
      `;
      const match = matchRows[0];
      if (!match) return { kind: 'match_not_found' as const };

      const availableCycles = await tx.$queryRaw<AnalyticsCycleRow[]>`
        SELECT id, cycle_number, status, result_summary
        FROM match_cycles
        WHERE match_id = ${matchId}
        ORDER BY cycle_number DESC
        LIMIT ${MAX_AVAILABLE_CYCLES}
      `;

      let targetCycle: AnalyticsCycleRow | null = null;
      if (requestedCycleNumber !== undefined) {
        const matched = await tx.$queryRaw<AnalyticsCycleRow[]>`
          SELECT id, cycle_number, status, result_summary
          FROM match_cycles
          WHERE match_id = ${matchId}
            AND cycle_number = ${requestedCycleNumber}
          LIMIT 1
        `;
        targetCycle = matched[0] ?? null;
        if (!targetCycle) {
          return { kind: 'cycle_not_found' as const, cycleNumber: requestedCycleNumber };
        }
      } else if (match.current_cycle_id) {
        const current = availableCycles.find((c) => c.id === match.current_cycle_id);
        if (current) {
          targetCycle = current;
        } else {
          const fetched = await tx.$queryRaw<AnalyticsCycleRow[]>`
            SELECT id, cycle_number, status, result_summary
            FROM match_cycles
            WHERE id = ${match.current_cycle_id}::uuid
            LIMIT 1
          `;
          targetCycle = fetched[0] ?? null;
        }
      }

      if (!targetCycle) {
        return {
          kind: 'ok' as const,
          dto: {
            matchId: match.id,
            title: match.title,
            isSimulated: match.is_simulated,
            maxOvers: match.max_overs,
            cycleNumber: 1,
            cycleStatus: 'LIVE' as const,
            isCurrentCycle: true,
            resultSummary: null,
            lastIncludedSeq: 0,
            snapshotAt: new Date().toISOString(),
            teamA: { code: match.team_a_code, name: match.team_a_name },
            teamB: { code: match.team_b_code, name: match.team_b_name },
            availableCycles: availableCycles.map((c) => ({
              cycleNumber: c.cycle_number,
              status: c.status,
              resultSummary: c.result_summary,
            })),
            momentumFormula: 'rolling_3_over_run_rate = (windowRuns * 6) / windowLegalBalls',
            innings: [],
          },
        };
      }

      const inningsRows = await tx.$queryRaw<AnalyticsInningsRow[]>`
        SELECT
          i.id,
          i.innings_number,
          i.status,
          i.batting_team_id,
          bt.code AS batting_team_code,
          bt.name AS batting_team_name,
          bwt.code AS bowling_team_code,
          bwt.name AS bowling_team_name,
          i.total_runs,
          i.wickets,
          i.legal_balls,
          i.target_runs,
          i.extras_total,
          i.wides,
          i.no_balls,
          i.byes,
          i.leg_byes,
          i.striker_id,
          i.non_striker_id,
          i.current_bowler_id
        FROM innings i
        JOIN teams bt ON bt.id = i.batting_team_id
        JOIN teams bwt ON bwt.id = i.bowling_team_id
        WHERE i.match_cycle_id = ${targetCycle.id}::uuid
        ORDER BY i.innings_number ASC
      `;

      const inningsIds = inningsRows.map((i) => i.id);
      const teamIds = [...new Set(inningsRows.map((i) => i.batting_team_id))];

      const players =
        teamIds.length === 0
          ? []
          : await tx.$queryRaw<AnalyticsPlayerRow[]>`
              SELECT id, team_id, name, batting_order
              FROM players
              WHERE team_id = ANY(${teamIds}::uuid[])
              ORDER BY batting_order ASC
            `;

      const deliveries =
        inningsIds.length === 0
          ? []
          : await tx.$queryRaw<AnalyticsDeliveryRow[]>`
              SELECT
                b.innings_id,
                b.seq,
                b.over_number,
                b.is_legal,
                b.batter_id,
                bat.name AS batter_name,
                b.non_striker_id,
                ns.name AS non_striker_name,
                b.bowler_id,
                bowl.name AS bowler_name,
                b.batting_runs,
                b.extra_type,
                b.extra_runs,
                b.wide_runs,
                b.no_ball_runs,
                b.total_runs,
                b.is_boundary,
                b.is_wicket,
                b.wicket_type,
                b.dismissed_player_id,
                dp.name AS dismissed_player_name,
                b.score_runs_after,
                b.score_wickets_after,
                b.legal_balls_after
              FROM ball_deliveries b
              JOIN players bat ON bat.id = b.batter_id
              JOIN players ns ON ns.id = b.non_striker_id
              JOIN players bowl ON bowl.id = b.bowler_id
              LEFT JOIN players dp ON dp.id = b.dismissed_player_id
              WHERE b.innings_id = ANY(${inningsIds}::uuid[])
                AND b.match_cycle_id = ${targetCycle.id}::uuid
              ORDER BY b.seq ASC
            `;

      const deliveriesByInnings = new Map<string, AnalyticsDeliveryRow[]>();
      let maxSeq = 0n;
      for (const d of deliveries) {
        if (d.seq > maxSeq) maxSeq = d.seq;
        const list = deliveriesByInnings.get(d.innings_id);
        if (list) list.push(d);
        else deliveriesByInnings.set(d.innings_id, [d]);
      }

      const playersByTeam = new Map<string, AnalyticsPlayerRow[]>();
      for (const p of players) {
        const list = playersByTeam.get(p.team_id);
        if (list) list.push(p);
        else playersByTeam.set(p.team_id, [p]);
      }

      const inningsDtos = inningsRows.map((inn) =>
        buildInningsAnalytics({
          innings: inn,
          deliveries: deliveriesByInnings.get(inn.id) ?? [],
          battingSquad: playersByTeam.get(inn.batting_team_id) ?? [],
          maxOvers: match.max_overs,
        }),
      );

      return {
        kind: 'ok' as const,
        dto: {
          matchId: match.id,
          title: match.title,
          isSimulated: match.is_simulated,
          maxOvers: match.max_overs,
          cycleNumber: targetCycle.cycle_number,
          cycleStatus: targetCycle.status,
          isCurrentCycle: targetCycle.id === match.current_cycle_id,
          resultSummary: targetCycle.result_summary,
          lastIncludedSeq: toSafeSeqNumber(maxSeq),
          snapshotAt: new Date().toISOString(),
          teamA: { code: match.team_a_code, name: match.team_a_name },
          teamB: { code: match.team_b_code, name: match.team_b_name },
          availableCycles: availableCycles.map((c) => ({
            cycleNumber: c.cycle_number,
            status: c.status,
            resultSummary: c.result_summary,
          })),
          momentumFormula: 'rolling_3_over_run_rate = (windowRuns * 6) / windowLegalBalls',
          innings: inningsDtos,
        },
      };
    },
    { isolationLevel: 'RepeatableRead' },
  );

  if (result.kind === 'match_not_found') {
    throw new AppError(404, `Match "${matchId}" not found`, 'MATCH_NOT_FOUND');
  }
  if (result.kind === 'cycle_not_found') {
    throw new AppError(
      404,
      `Cycle #${result.cycleNumber} not found for match "${matchId}"`,
      'CYCLE_NOT_FOUND',
    );
  }
  return result.dto;
}
