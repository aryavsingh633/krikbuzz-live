import type { Prisma } from '../../generated/prisma/client.js';
import {
  calculateCurrentRunRate,
  calculateEconomyRate,
  calculateRequiredRunRate,
  calculateStrikeRate,
  formatOvers,
} from '../scoring/index.js';
import type {
  AskBattingLeader,
  AskBowlingLeader,
  AskCycleResult,
  AskDataContext,
  AskMatchScoreFacts,
  AskOverSummary,
  AskRecentDelivery,
} from './ask.types.js';

interface ActiveMatchRow {
  match_id: string;
  max_overs: number;
  last_seq: bigint;
  cycle_id: string | null;
  cycle_number: number | null;
  cycle_status: 'LIVE' | 'COMPLETED' | null;
  winner_team_name: string | null;
  result_summary: string | null;
}

interface InningsRow {
  id: string;
  innings_number: number;
  status: 'LIVE' | 'COMPLETED';
  total_runs: number;
  wickets: number;
  legal_balls: number;
  target_runs: number | null;
  is_free_hit: boolean;
  extras_total: number;
  wides: number;
  no_balls: number;
  byes: number;
  leg_byes: number;
  batting_team_code: string;
  batting_team_name: string;
  bowling_team_code: string;
  bowling_team_name: string;
}

interface DeliveryStatRow {
  seq: bigint;
  innings_number: number;
  over_number: number;
  legal_ball_in_over: number;
  is_legal: boolean;
  batter_id: string;
  batter_name: string;
  bowler_id: string;
  bowler_name: string;
  batting_runs: number;
  extra_type: 'NONE' | 'WIDE' | 'NO_BALL' | 'BYE' | 'LEG_BYE';
  extra_runs: number;
  wide_runs: number;
  no_ball_runs: number;
  total_runs: number;
  is_wicket: boolean;
  wicket_type: string | null;
  dismissed_player_id: string | null;
  event_code: string;
  description: string;
}

export interface SnapshotReader {
  context: AskDataContext;
  inningsId: string | null;
  getMatchScore(): AskMatchScoreFacts | null;
  getCurrentRunRate(): number | null;
  getRequiredRunRate(): number | null;
  getRunsRequiredToWin(): number | null;
  getRemainingLegalBalls(): number | null;
  getTopScorers(limit?: number): AskBattingLeader[];
  getTopBowlers(limit?: number): AskBowlingLeader[];
  getPlayerBattingStats(queryName: string): { status: 'FOUND'; stat: AskBattingLeader } | { status: 'NOT_BATTED'; name: string } | { status: 'AMBIGUOUS'; matches: string[] } | { status: 'UNKNOWN' };
  getPlayerBowlingStats(queryName: string): { status: 'FOUND'; stat: AskBowlingLeader } | { status: 'NOT_BOWLED'; name: string } | { status: 'AMBIGUOUS'; matches: string[] } | { status: 'UNKNOWN' };
  getLastOverSummary(): AskOverSummary | null;
  getRecentDeliveries(limit?: number): AskRecentDelivery[];
  getMatchResult(): AskCycleResult;
  getPreviousMatchResult(): AskCycleResult | null;
}

/** Resolves a fuzzy player query strictly against the match squad (never invents names). */
export function resolveSquadPlayer(
  queryName: string,
  roster: readonly { id: string; name: string }[],
): { status: 'EXACT'; id: string; name: string } | { status: 'AMBIGUOUS'; matches: string[] } | { status: 'UNKNOWN' } {
  const norm = queryName.trim().toLowerCase().replace(/\./g, ' ').replace(/\s+/g, ' ');
  if (!norm) return { status: 'UNKNOWN' };

  const exact = roster.filter(
    (p) => p.name.toLowerCase().replace(/\./g, ' ').replace(/\s+/g, ' ') === norm,
  );
  if (exact.length === 1) return { status: 'EXACT', id: exact[0]!.id, name: exact[0]!.name };

  const tokens = norm.split(' ').filter((t) => t.length >= 2);
  const partial = roster.filter((p) => {
    const pNorm = p.name.toLowerCase().replace(/\./g, ' ').replace(/\s+/g, ' ');
    if (pNorm.includes(norm)) return true;
    return tokens.length > 0 && tokens.every((t) => pNorm.includes(t));
  });

  if (partial.length === 1) return { status: 'EXACT', id: partial[0]!.id, name: partial[0]!.name };
  if (partial.length > 1) return { status: 'AMBIGUOUS', matches: partial.map((p) => p.name) };
  return { status: 'UNKNOWN' };
}

/**
 * Loads one consistent match snapshot (called INSIDE a `REPEATABLE READ READ ONLY` transaction)
 * and exposes all 13 allowlisted deterministic statistics functions reusing `scoring/` math.
 *
 * ZERO arbitrary SQL is ever constructed from LLM or user input.
 */
export async function loadAskSnapshot(
  tx: Prisma.TransactionClient,
  matchId: string,
  requestedInnings: 1 | 2 | null = null,
): Promise<SnapshotReader | null> {
  const matchRows = await tx.$queryRaw<ActiveMatchRow[]>`
    SELECT
      m.id AS match_id,
      m.max_overs,
      m.last_seq,
      mc.id AS cycle_id,
      mc.cycle_number,
      mc.status AS cycle_status,
      wt.name AS winner_team_name,
      mc.result_summary
    FROM matches m
    LEFT JOIN match_cycles mc ON mc.id = m.current_cycle_id
    LEFT JOIN teams wt ON wt.id = mc.winner_team_id
    WHERE m.id = ${matchId}
    LIMIT 1
  `;
  const matchRow = matchRows[0];
  if (!matchRow) return null;

  const roster = await tx.$queryRaw<Array<{ id: string; name: string }>>`
    SELECT p.id, p.name
    FROM matches m
    JOIN players p ON p.team_id IN (m.team_a_id, m.team_b_id)
    WHERE m.id = ${matchId}
    ORDER BY p.team_id, p.batting_order ASC
  `;

  // Previous completed match cycle (if any).
  const prevCycleRows = await tx.$queryRaw<
    Array<{
      cycle_number: number;
      status: 'LIVE' | 'COMPLETED';
      winner_team_name: string | null;
      result_summary: string | null;
    }>
  >`
    SELECT
      mc.cycle_number,
      mc.status,
      wt.name AS winner_team_name,
      mc.result_summary
    FROM match_cycles mc
    LEFT JOIN teams wt ON wt.id = mc.winner_team_id
    WHERE mc.match_id = ${matchId}
      AND mc.status = 'COMPLETED'
    ORDER BY mc.cycle_number DESC
    LIMIT 1
  `;
  const prevRow = prevCycleRows[0];
  const previousCycle: AskCycleResult | null = prevRow
    ? {
        cycleNumber: prevRow.cycle_number,
        status: prevRow.status,
        winnerTeamName: prevRow.winner_team_name,
        resultSummary: prevRow.result_summary,
      }
    : null;

  const activeCycle: AskCycleResult = {
    cycleNumber: matchRow.cycle_number ?? 1,
    status: matchRow.cycle_status ?? 'LIVE',
    winnerTeamName: matchRow.winner_team_name,
    resultSummary: matchRow.result_summary,
  };

  let inningsRow: InningsRow | null = null;
  if (matchRow.cycle_id) {
    const inningsRows = requestedInnings
      ? await tx.$queryRaw<InningsRow[]>`
          SELECT
            i.id, i.innings_number, i.status, i.total_runs, i.wickets, i.legal_balls,
            i.target_runs, i.is_free_hit, i.extras_total, i.wides, i.no_balls, i.byes, i.leg_byes,
            bt.code AS batting_team_code, bt.name AS batting_team_name,
            bwt.code AS bowling_team_code, bwt.name AS bowling_team_name
          FROM innings i
          JOIN teams bt ON bt.id = i.batting_team_id
          JOIN teams bwt ON bwt.id = i.bowling_team_id
          WHERE i.match_cycle_id = ${matchRow.cycle_id}::uuid
            AND i.innings_number = ${requestedInnings}::smallint
          LIMIT 1
        `
      : await tx.$queryRaw<InningsRow[]>`
          SELECT
            i.id, i.innings_number, i.status, i.total_runs, i.wickets, i.legal_balls,
            i.target_runs, i.is_free_hit, i.extras_total, i.wides, i.no_balls, i.byes, i.leg_byes,
            bt.code AS batting_team_code, bt.name AS batting_team_name,
            bwt.code AS bowling_team_code, bwt.name AS bowling_team_name
          FROM innings i
          JOIN teams bt ON bt.id = i.batting_team_id
          JOIN teams bwt ON bwt.id = i.bowling_team_id
          WHERE i.match_cycle_id = ${matchRow.cycle_id}::uuid
          ORDER BY i.innings_number DESC
          LIMIT 1
        `;
    inningsRow = inningsRows[0] ?? null;
  }

  let deliveries: DeliveryStatRow[] = [];
  if (inningsRow) {
    deliveries = await tx.$queryRaw<DeliveryStatRow[]>`
      SELECT
        b.seq, b.innings_number, b.over_number, b.legal_ball_in_over, b.is_legal,
        b.batter_id, bat.name AS batter_name,
        b.bowler_id, bowl.name AS bowler_name,
        b.batting_runs, b.extra_type, b.extra_runs, b.wide_runs, b.no_ball_runs,
        b.total_runs, b.is_wicket, b.wicket_type, b.dismissed_player_id,
        b.event_code, b.description
      FROM ball_deliveries b
      JOIN players bat ON bat.id = b.batter_id
      JOIN players bowl ON bowl.id = b.bowler_id
      WHERE b.innings_id = ${inningsRow.id}::uuid
      ORDER BY b.seq ASC
    `;
  }

  const maxLegalBalls = matchRow.max_overs * 6;
  const scoreFacts: AskMatchScoreFacts | null = inningsRow
    ? (() => {
        const remainingLegalBalls = Math.max(0, maxLegalBalls - inningsRow.legal_balls);
        const runsRequired =
          inningsRow.innings_number === 2 && inningsRow.target_runs !== null
            ? Math.max(0, inningsRow.target_runs - inningsRow.total_runs)
            : null;
        return {
          cycleNumber: activeCycle.cycleNumber,
          cycleStatus: activeCycle.status,
          inningsNumber: inningsRow.innings_number,
          inningsStatus: inningsRow.status,
          battingTeamCode: inningsRow.batting_team_code,
          battingTeamName: inningsRow.batting_team_name,
          bowlingTeamCode: inningsRow.bowling_team_code,
          bowlingTeamName: inningsRow.bowling_team_name,
          runs: inningsRow.total_runs,
          wickets: inningsRow.wickets,
          legalBalls: inningsRow.legal_balls,
          maxOvers: matchRow.max_overs,
          overs: formatOvers(inningsRow.legal_balls),
          currentRunRate: calculateCurrentRunRate(inningsRow.total_runs, inningsRow.legal_balls),
          requiredRunRate:
            inningsRow.innings_number === 2 && inningsRow.target_runs !== null
              ? calculateRequiredRunRate(
                  inningsRow.total_runs,
                  inningsRow.target_runs,
                  remainingLegalBalls,
                )
              : null,
          targetRuns: inningsRow.target_runs,
          runsRequired,
          remainingLegalBalls,
          isFreeHit: inningsRow.is_free_hit,
          extras: {
            total: inningsRow.extras_total,
            wides: inningsRow.wides,
            noBalls: inningsRow.no_balls,
            byes: inningsRow.byes,
            legByes: inningsRow.leg_byes,
          },
        };
      })()
    : null;

  // Compute authoritative batting & bowling leaderboards from persisted deliveries.
  const batterMap = new Map<
    string,
    { id: string; name: string; runs: number; balls: number; fours: number; sixes: number; isOut: boolean }
  >();
  const dismissedIds = new Set<string>();
  const bowlerMap = new Map<
    string,
    { id: string; name: string; wickets: number; runsConceded: number; legalBalls: number; overTotals: Map<number, { legal: number; conceded: number }> }
  >();

  for (const d of deliveries) {
    if (d.is_wicket && d.dismissed_player_id) {
      dismissedIds.add(d.dismissed_player_id);
    }

    let b = batterMap.get(d.batter_id);
    if (!b) {
      b = { id: d.batter_id, name: d.batter_name, runs: 0, balls: 0, fours: 0, sixes: 0, isOut: false };
      batterMap.set(d.batter_id, b);
    }
    b.runs += d.batting_runs;
    // Wides do NOT count as balls faced; legal balls and no-balls DO.
    if (d.extra_type !== 'WIDE') b.balls += 1;
    if (d.batting_runs === 4) b.fours += 1;
    if (d.batting_runs === 6) b.sixes += 1;

    let bw = bowlerMap.get(d.bowler_id);
    if (!bw) {
      bw = { id: d.bowler_id, name: d.bowler_name, wickets: 0, runsConceded: 0, legalBalls: 0, overTotals: new Map() };
      bowlerMap.set(d.bowler_id, bw);
    }
    const conceded = d.batting_runs + d.wide_runs + d.no_ball_runs;
    bw.runsConceded += conceded;
    if (d.is_legal) bw.legalBalls += 1;
    if (d.is_wicket && d.wicket_type !== 'RUN_OUT') bw.wickets += 1;
    const ov = bw.overTotals.get(d.over_number) ?? { legal: 0, conceded: 0 };
    if (d.is_legal) ov.legal += 1;
    ov.conceded += conceded;
    bw.overTotals.set(d.over_number, ov);
  }

  for (const b of batterMap.values()) {
    b.isOut = dismissedIds.has(b.id);
  }

  const battingList: AskBattingLeader[] = [...batterMap.values()]
    .map((b) => ({
      playerId: b.id,
      name: b.name,
      runs: b.runs,
      ballsFaced: b.balls,
      fours: b.fours,
      sixes: b.sixes,
      strikeRate: calculateStrikeRate(b.runs, b.balls) ?? 0,
      isOut: b.isOut,
    }))
    .sort((a, b) => b.runs - a.runs || a.ballsFaced - b.ballsFaced || a.name.localeCompare(b.name));

  const bowlingList: AskBowlingLeader[] = [...bowlerMap.values()]
    .map((bw) => {
      let maidens = 0;
      for (const ov of bw.overTotals.values()) {
        if (ov.legal === 6 && ov.conceded === 0) maidens += 1;
      }
      return {
        playerId: bw.id,
        name: bw.name,
        wickets: bw.wickets,
        runsConceded: bw.runsConceded,
        legalBalls: bw.legalBalls,
        overs: formatOvers(bw.legalBalls),
        economy: calculateEconomyRate(bw.runsConceded, bw.legalBalls),
        maidens,
      };
    })
    .sort((a, b) => b.wickets - a.wickets || a.runsConceded - b.runsConceded || a.name.localeCompare(b.name));

  return {
    context: {
      matchId: matchRow.match_id,
      maxOvers: matchRow.max_overs,
      lastSeq: Number(matchRow.last_seq),
      activeCycle,
      previousCycle,
      score: scoreFacts,
      rosterNames: roster.map((r) => r.name),
    },
    inningsId: inningsRow?.id ?? null,

    getMatchScore: () => scoreFacts,
    getCurrentRunRate: () => scoreFacts?.currentRunRate ?? null,
    getRequiredRunRate: () => scoreFacts?.requiredRunRate ?? null,
    getRunsRequiredToWin: () => scoreFacts?.runsRequired ?? null,
    getRemainingLegalBalls: () => (scoreFacts ? scoreFacts.remainingLegalBalls : null),

    getTopScorers(limit = 3): AskBattingLeader[] {
      if (battingList.length === 0) return [];
      const topRuns = battingList[0]!.runs;
      // Preserve ALL tied top scorers cleanly when limit <= 3.
      const tiedLeaders = battingList.filter((p) => p.runs === topRuns);
      return tiedLeaders.length > limit ? tiedLeaders : battingList.slice(0, limit);
    },

    getTopBowlers(limit = 3): AskBowlingLeader[] {
      if (bowlingList.length === 0) return [];
      const topWkts = bowlingList[0]!.wickets;
      const tiedLeaders = bowlingList.filter((p) => p.wickets === topWkts);
      return tiedLeaders.length > limit ? tiedLeaders : bowlingList.slice(0, limit);
    },

    getPlayerBattingStats(queryName: string) {
      const resolved = resolveSquadPlayer(queryName, roster);
      if (resolved.status === 'UNKNOWN') return { status: 'UNKNOWN' };
      if (resolved.status === 'AMBIGUOUS') return { status: 'AMBIGUOUS', matches: resolved.matches };
      const stat = battingList.find((p) => p.playerId === resolved.id);
      if (!stat) return { status: 'NOT_BATTED', name: resolved.name };
      return { status: 'FOUND', stat };
    },

    getPlayerBowlingStats(queryName: string) {
      const resolved = resolveSquadPlayer(queryName, roster);
      if (resolved.status === 'UNKNOWN') return { status: 'UNKNOWN' };
      if (resolved.status === 'AMBIGUOUS') return { status: 'AMBIGUOUS', matches: resolved.matches };
      const stat = bowlingList.find((p) => p.playerId === resolved.id);
      if (!stat) return { status: 'NOT_BOWLED', name: resolved.name };
      return { status: 'FOUND', stat };
    },

    getLastOverSummary(): AskOverSummary | null {
      if (deliveries.length === 0) return null;
      const latestOverNum = deliveries[deliveries.length - 1]!.over_number;
      const inOver = deliveries.filter((d) => d.over_number === latestOverNum);
      const legalCount = inOver.filter((d) => d.is_legal).length;
      return {
        overNumber: latestOverNum,
        totalRuns: inOver.reduce((sum, d) => sum + d.total_runs, 0),
        wickets: inOver.filter((d) => d.is_wicket).length,
        deliveries: inOver.map((d) => d.event_code),
        isComplete: legalCount === 6,
      };
    },

    getRecentDeliveries(limit = 5): AskRecentDelivery[] {
      return deliveries
        .slice(-Math.max(1, Math.min(10, limit)))
        .map((d) => ({
          seq: Number(d.seq),
          overNotation: formatOvers((d.over_number - 1) * 6 + d.legal_ball_in_over),
          batter: d.batter_name,
          bowler: d.bowler_name,
          eventCode: d.event_code,
          totalRuns: d.total_runs,
          isWicket: d.is_wicket,
          description: d.description,
        }));
    },

    getMatchResult: () => activeCycle,
    getPreviousMatchResult: () => previousCycle,
  };
}
