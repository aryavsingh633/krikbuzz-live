import {
  calculateCurrentRunRate,
  calculateEconomyRate,
  calculateStrikeRate,
  formatOvers,
  roundRate,
} from '../scoring/index.js';
import type {
  InningsChaseOutcome,
  InningsCompletionReason,
  InningsSummaryBatterLeader,
  InningsSummaryBowlerLeader,
  InningsSummaryContext,
  InningsSummaryFact,
  InningsSummaryOverHighlight,
  InningsSummarySnapshot,
} from './innings-summary.types.js';

export interface InningsSummaryDeliveryInput {
  readonly seq: bigint | number;
  readonly overNumber: number;
  readonly isLegal: boolean;
  readonly batterId: string;
  readonly batterName: string;
  readonly bowlerId: string;
  readonly bowlerName: string;
  readonly battingRuns: number;
  readonly extraType: 'NONE' | 'WIDE' | 'NO_BALL' | 'BYE' | 'LEG_BYE';
  readonly extraRuns: number;
  readonly wideRuns: number;
  readonly noBallRuns: number;
  readonly totalRuns: number;
  readonly isBoundary: boolean;
  readonly isWicket: boolean;
  readonly wicketType: string | null;
  readonly dismissedPlayerId: string | null;
}

export interface InningsSummarySourceInput {
  readonly matchId: string;
  readonly maxOvers: number;
  readonly cycleNumber: number;
  readonly inningsNumber: 1 | 2;
  readonly battingTeam: { readonly code: string; readonly name: string };
  readonly bowlingTeam: { readonly code: string; readonly name: string };
  readonly totalRuns: number;
  readonly wickets: number;
  readonly legalBalls: number;
  readonly extras: {
    readonly total: number;
    readonly wides: number;
    readonly noBalls: number;
    readonly byes: number;
    readonly legByes: number;
  };
  readonly targetRuns: number | null;
  readonly terminalSeq: number;
  readonly deliveries: readonly InningsSummaryDeliveryInput[];
  readonly allPlayerNames: readonly string[];
}

function uniqueNumbers(values: Array<number | null | undefined>): number[] {
  const out = new Set<number>();
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v)) {
      out.add(v);
      out.add(Number(v.toFixed(1)));
      out.add(Number(v.toFixed(2)));
    }
  }
  return [...out];
}

function determineCompletionReason(
  inningsNumber: 1 | 2,
  totalRuns: number,
  wickets: number,
  legalBalls: number,
  maxOvers: number,
  targetRuns: number | null,
): InningsCompletionReason {
  if (inningsNumber === 2 && targetRuns !== null && totalRuns >= targetRuns) {
    return 'TARGET_CHASED';
  }
  if (wickets >= 10) {
    return 'ALL_OUT';
  }
  if (legalBalls >= maxOvers * 6) {
    return 'OVERS_COMPLETED';
  }
  return 'COMPLETED';
}

/**
 * Deterministically builds a grounded factual context and allowlisted highlight facts
 * strictly from ONE completed innings' persisted deliveries and authoritative scoring math.
 *
 * Tie-breaking rules (explicit & deterministic):
 * - Top batter: runs DESC -> ballsFaced ASC -> name ASC.
 * - Best bowler: wickets DESC -> runsConceded ASC -> legalBalls ASC -> name ASC.
 * - Highest completed over (6 legal balls only): totalRuns DESC -> overNumber ASC.
 *
 * Guarantees at least 3 distinct allowlisted facts even for ultra-short or zero-wicket innings.
 */
export function buildInningsSummaryContext(
  input: InningsSummarySourceInput,
): InningsSummaryContext {
  const batterMap = new Map<
    string,
    { id: string; name: string; runs: number; balls: number; fours: number; sixes: number; isOut: boolean }
  >();
  const dismissedIds = new Set<string>();
  const bowlerMap = new Map<
    string,
    {
      id: string;
      name: string;
      wickets: number;
      runsConceded: number;
      legalBalls: number;
      overTotals: Map<number, { legal: number; conceded: number }>;
    }
  >();
  const overMap = new Map<
    number,
    { legalBalls: number; totalRuns: number; wickets: number; fours: number; sixes: number }
  >();

  let totalFours = 0;
  let totalSixes = 0;

  for (const d of input.deliveries) {
    if (d.isWicket && d.dismissedPlayerId) {
      dismissedIds.add(d.dismissedPlayerId);
    }

    let b = batterMap.get(d.batterId);
    if (!b) {
      b = { id: d.batterId, name: d.batterName, runs: 0, balls: 0, fours: 0, sixes: 0, isOut: false };
      batterMap.set(d.batterId, b);
    }
    b.runs += d.battingRuns;
    // Wides do NOT count as balls faced; legal balls and no-balls DO.
    if (d.extraType !== 'WIDE') b.balls += 1;
    if (d.battingRuns === 4) {
      b.fours += 1;
      totalFours += 1;
    }
    if (d.battingRuns === 6) {
      b.sixes += 1;
      totalSixes += 1;
    }

    let bw = bowlerMap.get(d.bowlerId);
    if (!bw) {
      bw = {
        id: d.bowlerId,
        name: d.bowlerName,
        wickets: 0,
        runsConceded: 0,
        legalBalls: 0,
        overTotals: new Map(),
      };
      bowlerMap.set(d.bowlerId, bw);
    }
    const conceded = d.battingRuns + d.wideRuns + d.noBallRuns;
    bw.runsConceded += conceded;
    if (d.isLegal) bw.legalBalls += 1;
    if (d.isWicket && d.wicketType !== 'RUN_OUT') bw.wickets += 1;
    const bwOver = bw.overTotals.get(d.overNumber) ?? { legal: 0, conceded: 0 };
    if (d.isLegal) bwOver.legal += 1;
    bwOver.conceded += conceded;
    bw.overTotals.set(d.overNumber, bwOver);

    const ov = overMap.get(d.overNumber) ?? {
      legalBalls: 0,
      totalRuns: 0,
      wickets: 0,
      fours: 0,
      sixes: 0,
    };
    if (d.isLegal) ov.legalBalls += 1;
    ov.totalRuns += d.totalRuns;
    if (d.isWicket) ov.wickets += 1;
    if (d.battingRuns === 4) ov.fours += 1;
    if (d.battingRuns === 6) ov.sixes += 1;
    overMap.set(d.overNumber, ov);
  }

  for (const b of batterMap.values()) {
    b.isOut = dismissedIds.has(b.id);
  }

  const sortedBatters = [...batterMap.values()]
    .map((b) => ({
      playerId: b.id,
      name: b.name,
      runs: b.runs,
      ballsFaced: b.balls,
      fours: b.fours,
      sixes: b.sixes,
      strikeRate: roundRate(calculateStrikeRate(b.runs, b.balls)) ?? 0,
      isOut: b.isOut,
      tiedCount: 1,
    }))
    .sort((a, b) => b.runs - a.runs || a.ballsFaced - b.ballsFaced || a.name.localeCompare(b.name));

  const battingPerformances: InningsSummaryBatterLeader[] = sortedBatters.map((b) => ({
    ...b,
    tiedCount: sortedBatters.filter((x) => x.runs === b.runs).length,
  }));

  const sortedBowlers = [...bowlerMap.values()]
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
        economy: roundRate(calculateEconomyRate(bw.runsConceded, bw.legalBalls)),
        maidens,
        tiedCount: 1,
      };
    })
    .sort(
      (a, b) =>
        b.wickets - a.wickets ||
        a.runsConceded - b.runsConceded ||
        a.legalBalls - b.legalBalls ||
        a.name.localeCompare(b.name),
    );

  const bowlingPerformances: InningsSummaryBowlerLeader[] = sortedBowlers.map((bw) => ({
    ...bw,
    tiedCount: sortedBowlers.filter(
      (x) => x.wickets === bw.wickets && x.runsConceded === bw.runsConceded,
    ).length,
  }));

  // Completed overs ONLY (6 legal deliveries) — incomplete terminal overs never qualify.
  const completedOvers: InningsSummaryOverHighlight[] = [...overMap.entries()]
    .filter(([, ov]) => ov.legalBalls === 6)
    .map(([overNumber, ov]) => ({
      overNumber,
      totalRuns: ov.totalRuns,
      wickets: ov.wickets,
      fours: ov.fours,
      sixes: ov.sixes,
      legalBalls: ov.legalBalls,
    }))
    .sort((a, b) => b.totalRuns - a.totalRuns || a.overNumber - b.overNumber);

  const highestScorer = battingPerformances[0] ?? null;
  const bestBowler = bowlingPerformances[0] ?? null;
  const highestCompletedOver = completedOvers[0] ?? null;
  const overs = formatOvers(input.legalBalls);
  const runRate = roundRate(calculateCurrentRunRate(input.totalRuns, input.legalBalls));
  const completionReason = determineCompletionReason(
    input.inningsNumber,
    input.totalRuns,
    input.wickets,
    input.legalBalls,
    input.maxOvers,
    input.targetRuns,
  );

  let chaseOutcome: InningsChaseOutcome = null;
  let marginText: string | null = null;
  let marginNumber: number | null = null;
  if (input.inningsNumber === 2 && input.targetRuns !== null) {
    const firstInningsRuns = input.targetRuns - 1;
    if (input.totalRuns >= input.targetRuns) {
      chaseOutcome = 'WON_BY_WICKETS';
      marginNumber = Math.max(0, 10 - input.wickets);
      marginText = `${input.battingTeam.code} won by ${marginNumber} wicket${marginNumber === 1 ? '' : 's'}`;
    } else if (input.totalRuns === firstInningsRuns) {
      chaseOutcome = 'TIED';
      marginText = 'Match tied';
    } else {
      chaseOutcome = 'WON_BY_RUNS';
      marginNumber = firstInningsRuns - input.totalRuns;
      marginText = `${input.bowlingTeam.code} won by ${marginNumber} run${marginNumber === 1 ? '' : 's'}`;
    }
  }

  const snapshot: InningsSummarySnapshot = {
    matchId: input.matchId,
    cycleNumber: input.cycleNumber,
    inningsNumber: input.inningsNumber,
    battingTeam: input.battingTeam,
    bowlingTeam: input.bowlingTeam,
    totalRuns: input.totalRuns,
    wickets: input.wickets,
    legalBalls: input.legalBalls,
    maxOvers: input.maxOvers,
    overs,
    runRate,
    extras: input.extras,
    targetRuns: input.targetRuns,
    chaseOutcome,
    marginText,
    completionReason,
    terminalSeq: input.terminalSeq,
    boundaries: { fours: totalFours, sixes: totalSixes },
    highestScorer,
    bestBowler,
    highestCompletedOver,
  };

  const allowlistedFacts: InningsSummaryFact[] = [];
  const bothTeamTokens = [
    input.battingTeam.code,
    input.battingTeam.name,
    input.bowlingTeam.code,
    input.bowlingTeam.name,
  ];
  const battingTeamTokens = [input.battingTeam.code, input.battingTeam.name];
  const bowlingTeamTokens = [input.bowlingTeam.code, input.bowlingTeam.name];

  // Fact 1: Innings final total (always available).
  const rrText = runRate !== null ? ` (RR ${runRate.toFixed(2)})` : '';
  const inningsCompletedOvers = Math.floor(input.legalBalls / 6);
  const inningsRemainingBalls = input.legalBalls % 6;
  allowlistedFacts.push({
    factId: 'INNINGS_TOTAL',
    category: 'innings_total',
    factLine: `${input.battingTeam.code} ${input.totalRuns}/${input.wickets} in ${overs} overs${rrText}`,
    playerNames: [],
    teamCodes: bothTeamTokens,
    allowedNumbers: uniqueNumbers([
      input.inningsNumber,
      input.totalRuns,
      input.wickets,
      input.legalBalls,
      runRate,
    ]),
    allowedOvers: [overs, `${input.maxOvers}.0`],
    allowedFigures: [`${input.totalRuns}/${input.wickets}`],
    // Exact contextual values: prevents "17" (from 17.0 overs) or "188" (innings-2 target)
    // from leaking into run/wicket counts while allowing accurate natural phrasing.
    expectedCompletedOvers: inningsCompletedOvers,
    expectedRemainingBalls: inningsRemainingBalls,
    expectedMaxOvers: input.maxOvers,
    expectedTargetRuns:
      input.inningsNumber === 1 ? input.totalRuns + 1 : input.targetRuns,
  });

  // Fact 2: Chase outcome (2nd innings only).
  if (input.inningsNumber === 2 && input.targetRuns !== null && chaseOutcome && marginText) {
    allowlistedFacts.push({
      factId: 'CHASE_OUTCOME',
      category: 'chase_outcome',
      factLine: `Target ${input.targetRuns} — ${marginText}`,
      playerNames: [],
      teamCodes: bothTeamTokens,
      allowedNumbers: uniqueNumbers([
        input.inningsNumber,
        input.targetRuns,
        input.totalRuns,
        input.wickets,
        marginNumber,
        input.legalBalls,
      ]),
      allowedOvers: [overs],
      allowedFigures: [`${input.totalRuns}/${input.wickets}`],
      expectedCompletedOvers: inningsCompletedOvers,
      expectedRemainingBalls: inningsRemainingBalls,
      expectedMaxOvers: input.maxOvers,
      expectedTargetRuns: input.targetRuns,
    });
  }

  // Fact 3: Highest-scoring batter (when at least one delivery faced).
  if (highestScorer) {
    const tieNote = highestScorer.tiedCount > 1 ? ` (tied top score)` : '';
    const notOutMark = highestScorer.isOut ? '' : '*';
    allowlistedFacts.push({
      factId: 'TOP_BATTER',
      category: 'top_batter',
      factLine: `${highestScorer.name}: ${highestScorer.runs}${notOutMark} (${highestScorer.ballsFaced}b, ${highestScorer.fours}x4, ${highestScorer.sixes}x6, SR ${highestScorer.strikeRate.toFixed(1)})${tieNote}`,
      playerNames: [highestScorer.name],
      teamCodes: battingTeamTokens,
      allowedNumbers: uniqueNumbers([
        input.inningsNumber,
        highestScorer.runs,
        highestScorer.ballsFaced,
        highestScorer.fours,
        highestScorer.sixes,
        highestScorer.strikeRate,
        4,
        6,
      ]),
      allowedOvers: [],
      allowedFigures: [],
    });
  }

  // Fact 4: Best bowling figures (handles both wicket-taking and zero-wicket innings accurately).
  if (bestBowler) {
    const econText = bestBowler.economy !== null ? `, econ ${bestBowler.economy.toFixed(2)}` : '';
    const tieNote = bestBowler.tiedCount > 1 ? ' (tied figures)' : '';
    allowlistedFacts.push({
      factId: bestBowler.wickets > 0 ? 'BEST_BOWLER' : 'ECONOMY_BOWLER',
      category: 'best_bowler',
      factLine: `${bestBowler.name}: ${bestBowler.wickets}/${bestBowler.runsConceded} (${bestBowler.overs} ov${econText})${tieNote}`,
      playerNames: [bestBowler.name],
      teamCodes: bowlingTeamTokens,
      allowedNumbers: uniqueNumbers([
        input.inningsNumber,
        bestBowler.wickets,
        bestBowler.runsConceded,
        bestBowler.legalBalls,
        bestBowler.economy,
        bestBowler.maidens,
      ]),
      allowedOvers: [bestBowler.overs],
      allowedFigures: [`${bestBowler.wickets}/${bestBowler.runsConceded}`],
      // Exact bowler-specific over components (keeps completed overs out of general allowedNumbers
      // so "3 overs" passes for 18 legal balls while "3 wickets" still fails for a 2-wicket haul).
      expectedCompletedOvers: Math.floor(bestBowler.legalBalls / 6),
      expectedRemainingBalls: bestBowler.legalBalls % 6,
    });
  }

  // Fact 5: Highest-scoring completed over (only when at least one 6-ball over completed).
  if (highestCompletedOver) {
    allowlistedFacts.push({
      factId: 'BEST_OVER',
      category: 'best_over',
      factLine: `Over ${highestCompletedOver.overNumber}: ${highestCompletedOver.totalRuns} runs, ${highestCompletedOver.wickets} wkt (${highestCompletedOver.fours}x4, ${highestCompletedOver.sixes}x6)`,
      playerNames: [],
      teamCodes: bothTeamTokens,
      allowedNumbers: uniqueNumbers([
        input.inningsNumber,
        highestCompletedOver.overNumber,
        highestCompletedOver.totalRuns,
        highestCompletedOver.wickets,
        highestCompletedOver.fours,
        highestCompletedOver.sixes,
        6,
        4,
      ]),
      allowedOvers: [],
      allowedFigures: [],
    });
  }

  // Fact 6: Boundaries summary (guarantees 3+ distinct facts even in short 0-wicket innings).
  allowlistedFacts.push({
    factId: 'BOUNDARIES',
    category: 'boundaries',
    factLine: `${input.battingTeam.code} hit ${totalFours} fours and ${totalSixes} sixes`,
    playerNames: [],
    teamCodes: battingTeamTokens,
    allowedNumbers: uniqueNumbers([
      input.inningsNumber,
      totalFours,
      totalSixes,
      totalFours + totalSixes,
      4,
      6,
    ]),
    allowedOvers: [],
    allowedFigures: [],
  });

  // Fact 7: Extras breakdown (always available).
  allowlistedFacts.push({
    factId: 'EXTRAS',
    category: 'extras',
    factLine: `Extras: ${input.extras.total} (w ${input.extras.wides}, nb ${input.extras.noBalls}, b ${input.extras.byes}, lb ${input.extras.legByes})`,
    playerNames: [],
    teamCodes: bothTeamTokens,
    allowedNumbers: uniqueNumbers([
      input.inningsNumber,
      input.extras.total,
      input.extras.wides,
      input.extras.noBalls,
      input.extras.byes,
      input.extras.legByes,
    ]),
    allowedOvers: [],
    allowedFigures: [],
  });

  return {
    snapshot,
    allowlistedFacts,
    allPlayerNames: [...new Set(input.allPlayerNames)],
    allTeamCodes: [input.battingTeam.code, input.bowlingTeam.code],
    allTeamNames: [input.battingTeam.name, input.bowlingTeam.name],
    battingPerformances,
    bowlingPerformances,
  };
}
