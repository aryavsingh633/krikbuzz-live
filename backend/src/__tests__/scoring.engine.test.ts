import { describe, expect, it } from 'vitest';
import {
  applyDelivery,
  applyMatchDelivery,
  calculateCurrentRunRate,
  calculateEconomyRate,
  calculateMatchResult,
  calculateRequiredRunRate,
  calculateStrikeRate,
  createInningsState,
  createMatchState,
  formatOvers,
  getBallsInCurrentOver,
  getCompletedOvers,
  getCurrentOverNumber,
  getPredictionBucket,
  getRemainingLegalBalls,
  prepareSecondInnings,
  roundRate,
  toSafeSeqNumber,
  verifyInningsInvariants,
  type DeliveryInput,
  type InningsState,
} from '../modules/scoring/index.js';
import { TEAM_AUS, TEAM_IND } from './scoring.test-fixtures.js';

function startFirstInnings(): InningsState {
  return createInningsState({
    inningsNumber: 1,
    battingTeam: TEAM_IND,
    bowlingTeam: TEAM_AUS,
    strikerId: 'ind-1',
    nonStrikerId: 'ind-2',
  });
}

function bowlFair(state: InningsState, bowlerId: string, runs: number, isBoundary = false) {
  return applyDelivery(state, { extraType: 'NONE', bowlerId, battingRuns: runs, isBoundary });
}

describe('overs & sequence helpers', () => {
  it('formats integer legal balls cleanly without decimal math', () => {
    expect(formatOvers(0)).toBe('0.0');
    expect(formatOvers(5)).toBe('0.5');
    expect(formatOvers(6)).toBe('1.0');
    expect(formatOvers(89)).toBe('14.5');
    expect(formatOvers(120)).toBe('20.0');
    expect(getCompletedOvers(89)).toBe(14);
    expect(getBallsInCurrentOver(89)).toBe(5);
    expect(getCurrentOverNumber(0)).toBe(1);
    expect(getCurrentOverNumber(5)).toBe(1);
    expect(getCurrentOverNumber(6)).toBe(2);
    expect(getCurrentOverNumber(120)).toBe(20);
    expect(getRemainingLegalBalls(87)).toBe(33);
  });

  it('classifies prediction bucket boundaries accurately', () => {
    expect(getPredictionBucket(0)).toBe('0-5');
    expect(getPredictionBucket(5)).toBe('0-5');
    expect(getPredictionBucket(6)).toBe('6-10');
    expect(getPredictionBucket(10)).toBe('6-10');
    expect(getPredictionBucket(11)).toBe('11+');
    expect(getPredictionBucket(36)).toBe('11+');
  });

  it('converts bigint sequence numbers safely and rejects unsafe values', () => {
    expect(toSafeSeqNumber(0n)).toBe(0);
    expect(toSafeSeqNumber(BigInt(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER);
    expect(() => toSafeSeqNumber(-1n)).toThrow(/safe JSON integer/);
    expect(() => toSafeSeqNumber(BigInt(Number.MAX_SAFE_INTEGER) + 1n)).toThrow(/safe JSON integer/);
  });
});

describe('basic scoring & explicit boundaries', () => {
  it('scores dot, 1, 2, 3, boundary 4, boundary 6, and non-boundary 4 run', () => {
    let state = startFirstInnings();
    const originalSnapshot = structuredClone(state);

    state = bowlFair(state, 'aus-9', 0).state;
    state = bowlFair(state, 'aus-9', 1).state; // strike rotates to ind-2
    state = bowlFair(state, 'aus-9', 2).state; // stays ind-2
    state = bowlFair(state, 'aus-9', 3).state; // rotates to ind-1
    const fourBoundary = bowlFair(state, 'aus-9', 4, true);
    state = fourBoundary.state;
    const fourRun = bowlFair(state, 'aus-9', 4, false); // all-run 4 (NOT a boundary!)
    state = fourRun.state;

    // Input state must never be mutated
    expect(originalSnapshot.totalRuns).toBe(0);
    expect(fourBoundary.delivery.isFour).toBe(true);
    expect(fourRun.delivery.isFour).toBe(false);
    expect(fourRun.completedOver).toMatchObject({
      overNumber: 1,
      totalRuns: 14,
      legalBalls: 6,
      totalDeliveries: 6,
      status: 'COMPLETED',
      actualBucket: '11+',
    });

    expect(state.batters['ind-1']).toMatchObject({ runs: 9, ballsFaced: 4, fours: 1, sixes: 0 });
    expect(state.batters['ind-2']).toMatchObject({ runs: 5, ballsFaced: 2, fours: 0, sixes: 0 });
    expect(state.totalRuns).toBe(14);
    expect(state.legalBalls).toBe(6);

    const six = bowlFair(state, 'aus-11', 6, true);
    expect(six.delivery.isSix).toBe(true);
    expect(six.state.batters['ind-2']?.sixes).toBe(1);
    verifyInningsInvariants(six.state);
  });
});

describe('extras & illegal deliveries', () => {
  it('handles wides, multi-run wides, no-balls, no-ball+bat, no-ball+bye, bye, and leg-bye', () => {
    let state = startFirstInnings();

    // 1. Single wide: +1 team, +1 bowler, 0 legal ball, 0 batter ball faced, no rotation
    const wd1 = applyDelivery(state, { extraType: 'WIDE', bowlerId: 'aus-9' });
    state = wd1.state;
    expect(state.legalBalls).toBe(0);
    expect(state.currentOver.deliveryCount).toBe(1);
    expect(state.batters['ind-1']?.ballsFaced).toBe(0);
    expect(state.strikerId).toBe('ind-1');

    // 2. Wide + 1 run completed: +2 team, +2 bowler, strike swaps to ind-2
    const wd2 = applyDelivery(state, { extraType: 'WIDE', bowlerId: 'aus-9', additionalRuns: 1 });
    state = wd2.state;
    expect(state.totalRuns).toBe(3);
    expect(state.strikerId).toBe('ind-2');
    expect(state.currentOver.deliveryCount).toBe(2);

    // 3. No-ball without bat runs: +1 penalty, 0 legal ball, +1 ball faced, no swap, freeHit armed!
    const nb0 = applyDelivery(state, { extraType: 'NO_BALL', bowlerId: 'aus-9' });
    state = nb0.state;
    expect(state.freeHit).toBe(true);
    expect(state.totalRuns).toBe(4);
    expect(state.batters['ind-2']?.ballsFaced).toBe(1);
    expect(state.strikerId).toBe('ind-2');

    // 4. No-ball + 4 boundary off bat (free hit preserved!)
    const nb4 = applyDelivery(state, {
      extraType: 'NO_BALL',
      bowlerId: 'aus-9',
      battingRuns: 4,
      isBoundary: true,
    });
    state = nb4.state;
    expect(state.freeHit).toBe(true);
    expect(state.totalRuns).toBe(9);
    expect(state.batters['ind-2']).toMatchObject({ runs: 4, ballsFaced: 2, fours: 1 });

    // 5. No-ball + 2 byes (not charged to bowler!)
    const nbBye = applyDelivery(state, {
      extraType: 'NO_BALL',
      bowlerId: 'aus-9',
      byeRuns: 2,
    });
    state = nbBye.state;
    expect(state.totalRuns).toBe(12);
    expect(state.extras).toMatchObject({ wides: 3, noBalls: 3, byes: 2, legByes: 0, total: 8 });
    expect(state.bowlers['aus-9']?.runsConceded).toBe(10); // excludes 2 byes

    // 6. Legal bye (1) consumes free hit, legalBalls becomes 1, swap strike
    const bye = applyDelivery(state, { extraType: 'BYE', bowlerId: 'aus-9', extraRuns: 1 });
    state = bye.state;
    expect(state.freeHit).toBe(false);
    expect(state.legalBalls).toBe(1);
    expect(state.bowlers['aus-9']?.runsConceded).toBe(10);

    // 7. Legal leg-bye (1)
    const legBye = applyDelivery(state, { extraType: 'LEG_BYE', bowlerId: 'aus-9', extraRuns: 1 });
    state = legBye.state;
    expect(state.legalBalls).toBe(2);
    expect(state.extras.legByes).toBe(1);
    expect(state.bowlers['aus-9']?.runsConceded).toBe(10);

    verifyInningsInvariants(state);
  });

  it('rejects invalid extra combinations', () => {
    const state = startFirstInnings();
    expect(() =>
      applyDelivery(state, { extraType: 'NO_BALL', bowlerId: 'aus-9', byeRuns: 1, legByeRuns: 1 }),
    ).toThrow(/both byes and leg-byes/);
    expect(() =>
      applyDelivery(state, { extraType: 'NO_BALL', bowlerId: 'aus-9', battingRuns: 2, byeRuns: 1 }),
    ).toThrow(/both batting runs and byes/);
    expect(() =>
      applyDelivery(state, { extraType: 'BYE', bowlerId: 'aus-9', extraRuns: 0 }),
    ).toThrow(/extraRuns >= 1/);
  });
});

describe('wickets, dismissals, free hits & strike rotation', () => {
  it('supports BOWLED, CAUGHT (MCC Law 18.11), LBW, STUMPED, HIT_WICKET, and RUN_OUT', () => {
    let state = startFirstInnings();

    // BOWLED
    state = applyDelivery(state, {
      extraType: 'NONE',
      bowlerId: 'aus-9',
      battingRuns: 0,
      wicket: { type: 'BOWLED', dismissedRole: 'STRIKER' },
      incomingBatterId: 'ind-3',
    }).state;
    expect(state.batters['ind-1']?.status).toBe('OUT');
    expect(state.strikerId).toBe('ind-3');
    expect(state.bowlers['aus-9']?.wickets).toBe(1);

    // CAUGHT with completedRuns=1: incoming batter enters at STRIKER end (MCC Law 18.11)
    state = applyDelivery(state, {
      extraType: 'NONE',
      bowlerId: 'aus-9',
      battingRuns: 0,
      completedRuns: 1,
      wicket: { type: 'CAUGHT', dismissedRole: 'STRIKER' },
      incomingBatterId: 'ind-4',
    }).state;
    expect(state.strikerId).toBe('ind-4');
    expect(state.nonStrikerId).toBe('ind-2');

    // RUN_OUT non-striker: NO bowler wicket credit
    state = applyDelivery(state, {
      extraType: 'NONE',
      bowlerId: 'aus-9',
      battingRuns: 0,
      wicket: { type: 'RUN_OUT', dismissedRole: 'NON_STRIKER' },
      incomingBatterId: 'ind-5',
    }).state;
    expect(state.batters['ind-2']?.status).toBe('OUT');
    expect(state.nonStrikerId).toBe('ind-5');
    expect(state.bowlers['aus-9']?.wickets).toBe(2); // unchanged!

    // STUMPED on WIDE (legal per MCC Laws)
    state = applyDelivery(state, {
      extraType: 'WIDE',
      bowlerId: 'aus-9',
      wicket: { type: 'STUMPED', dismissedRole: 'STRIKER' },
      incomingBatterId: 'ind-6',
    }).state;
    expect(state.bowlers['aus-9']?.wickets).toBe(3);
    expect(state.strikerId).toBe('ind-6');

    // HIT_WICKET on fair ball
    state = applyDelivery(state, {
      extraType: 'NONE',
      bowlerId: 'aus-9',
      battingRuns: 0,
      wicket: { type: 'HIT_WICKET', dismissedRole: 'STRIKER' },
      incomingBatterId: 'ind-7',
    }).state;
    expect(state.bowlers['aus-9']?.wickets).toBe(4);

    // LBW
    state = applyDelivery(state, {
      extraType: 'NONE',
      bowlerId: 'aus-9',
      battingRuns: 0,
      wicket: { type: 'LBW', dismissedRole: 'STRIKER' },
      incomingBatterId: 'ind-8',
    }).state;
    expect(state.bowlers['aus-9']?.wickets).toBe(5);
    verifyInningsInvariants(state);
  });

  it('enforces free-hit survival across wide/no-ball/over boundary and restricts dismissals', () => {
    let state = startFirstInnings();
    // Arm free hit on ball 6 of over 1
    for (let i = 0; i < 5; i++) state = bowlFair(state, 'aus-9', 0).state;
    state = applyDelivery(state, { extraType: 'NO_BALL', bowlerId: 'aus-9' }).state;
    expect(state.freeHit).toBe(true);

    // Wide preserves free hit
    state = applyDelivery(state, { extraType: 'WIDE', bowlerId: 'aus-9' }).state;
    expect(state.freeHit).toBe(true);

    // Bowled on free hit rejected
    expect(() =>
      applyDelivery(state, {
        extraType: 'NONE',
        bowlerId: 'aus-9',
        battingRuns: 0,
        wicket: { type: 'BOWLED', dismissedRole: 'STRIKER' },
        incomingBatterId: 'ind-3',
      }),
    ).toThrow(/FREE_HIT|not permitted on a free hit/);

    // Invalid wicket on no-ball rejected
    expect(() =>
      applyDelivery(state, {
        extraType: 'NO_BALL',
        bowlerId: 'aus-9',
        wicket: { type: 'CAUGHT', dismissedRole: 'STRIKER' },
        incomingBatterId: 'ind-3',
      }),
    ).toThrow(/FREE_HIT|not permitted/);

    // Run-out IS permitted on free hit, and legal ball consumes free hit
    state = applyDelivery(state, {
      extraType: 'NONE',
      bowlerId: 'aus-9',
      battingRuns: 0,
      wicket: { type: 'RUN_OUT', dismissedRole: 'STRIKER' },
      incomingBatterId: 'ind-3',
    }).state;
    expect(state.freeHit).toBe(false);
    // End of over swap: non-striker ind-2 now on strike for Over 2!
    expect(state.strikerId).toBe('ind-2');
    expect(state.nonStrikerId).toBe('ind-3');
    verifyInningsInvariants(state);
  });

  it('handles odd run on 6th legal delivery (double swap puts same batter back on strike)', () => {
    let state = startFirstInnings();
    for (let i = 0; i < 5; i++) state = bowlFair(state, 'aus-9', 0).state;
    state = bowlFair(state, 'aus-9', 1).state;
    expect(state.currentOver.overNumber).toBe(2);
    expect(state.strikerId).toBe('ind-1');
    expect(state.nonStrikerId).toBe('ind-2');
  });
});

describe('bowling restrictions, maidens & run rates', () => {
  it('counts maiden even with byes/leg-byes and blocks consecutive overs & 5th over', () => {
    let state = startFirstInnings();
    // Over 1: 5 dots + 1 bye -> still a maiden for bowler!
    for (let i = 0; i < 5; i++) state = bowlFair(state, 'aus-9', 0).state;
    const endOver1 = applyDelivery(state, { extraType: 'BYE', bowlerId: 'aus-9', extraRuns: 1 });
    state = endOver1.state;
    expect(state.bowlers['aus-9']?.maidens).toBe(1);
    expect(endOver1.completedOver?.totalRuns).toBe(1);
    expect(endOver1.completedOver?.actualBucket).toBe('0-5');

    // Consecutive over blocked
    expect(() => bowlFair(state, 'aus-9', 0)).toThrow(/consecutive overs/);

    // Bowler quota: aus-9 bowls overs 1, 3, 5, 7 -> 5th over (9) rejected
    const alternate = ['aus-11', 'aus-9', 'aus-11', 'aus-9', 'aus-11', 'aus-9', 'aus-11'];
    for (const bowler of alternate) {
      for (let i = 0; i < 6; i++) state = bowlFair(state, bowler, 0).state;
    }
    expect(state.bowlers['aus-9']?.legalBalls).toBe(24);
    expect(() => bowlFair(state, 'aus-9', 0)).toThrow(/maximum allocation/);
  });

  it('computes CRR, RRR, SR, economy safely with zero-denominator guards', () => {
    expect(calculateCurrentRunRate(0, 0)).toBeNull();
    expect(roundRate(calculateCurrentRunRate(124, 87))).toBe(8.55);
    expect(calculateRequiredRunRate(100, null, 30)).toBeNull();
    expect(calculateRequiredRunRate(181, 181, 10)).toBe(0);
    expect(calculateRequiredRunRate(170, 181, 0)).toBeNull();
    expect(roundRate(calculateRequiredRunRate(120, 181, 30))).toBe(12.2);
    expect(calculateStrikeRate(0, 0)).toBeNull();
    expect(roundRate(calculateStrikeRate(42, 28))).toBe(150);
    expect(calculateEconomyRate(0, 0)).toBeNull();
    expect(roundRate(calculateEconomyRate(27, 18))).toBe(9);
  });
});

describe('innings completion, chase wins, voided overs & validation', () => {
  it('completes chase immediately via wide, voiding the partial over', () => {
    let match = createMatchState({
      matchId: 'demo',
      cycleNumber: 1,
      teamA: TEAM_IND,
      teamB: TEAM_AUS,
      battingFirstTeamId: TEAM_IND.id,
      openingStrikerId: 'ind-1',
      openingNonStrikerId: 'ind-2',
      config: { maxOvers: 1, maxWickets: 10, legalBallsPerOver: 6, maxOversPerBowler: 1 },
    });

    // IND scores 4 in 1 over (target = 5)
    match = applyMatchDelivery(match, { extraType: 'NONE', bowlerId: 'aus-9', battingRuns: 4, isBoundary: true }).matchState;
    for (let i = 0; i < 5; i++) {
      match = applyMatchDelivery(match, { extraType: 'NONE', bowlerId: 'aus-9', battingRuns: 0 }).matchState;
    }
    expect(match.firstInnings.status).toBe('COMPLETED');
    expect(match.firstInnings.endReason).toBe('MAX_OVERS');
    // Match must NOT be declared a tie yet!
    expect(match.result.status).toBe('IN_PROGRESS');

    const secondInnings = prepareSecondInnings(match.firstInnings, 'aus-1', 'aus-2');
    match = { ...match, secondInnings, currentInningsNumber: 2 };

    match = applyMatchDelivery(match, { extraType: 'NONE', bowlerId: 'ind-10', battingRuns: 4, isBoundary: true }).matchState;
    const winStep = applyMatchDelivery(match, { extraType: 'WIDE', bowlerId: 'ind-10' });
    match = winStep.matchState;

    expect(winStep.outcome.inningsCompleted).toBe(true);
    expect(winStep.outcome.state.endReason).toBe('TARGET_REACHED');
    expect(winStep.outcome.voidedOver).toMatchObject({
      overNumber: 1,
      status: 'VOIDED',
      actualBucket: null,
      totalRuns: 5,
    });
    expect(match.status).toBe('COMPLETED');
    expect(match.result).toMatchObject({
      status: 'WIN_BY_WICKETS',
      winnerTeamCode: 'AUS',
      marginWickets: 10,
      ballsRemaining: 5,
    });

    // Further deliveries rejected after completion
    expect(() =>
      applyMatchDelivery(match, { extraType: 'NONE', bowlerId: 'ind-10', battingRuns: 0 }),
    ).toThrow(/already completed/i);
  });

  it('computes WIN_BY_RUNS, TIE, tenth-wicket all-out, and rejects invalid inputs', () => {
    const config = { maxOvers: 1, maxWickets: 10, legalBallsPerOver: 6, maxOversPerBowler: 1 };
    let first = createInningsState({
      inningsNumber: 1,
      battingTeam: TEAM_IND,
      bowlingTeam: TEAM_AUS,
      strikerId: 'ind-1',
      nonStrikerId: 'ind-2',
      config,
    });

    for (let i = 0; i < 6; i++) first = bowlFair(first, 'aus-9', 1).state; // 6 runs
    expect(first.status).toBe('COMPLETED');

    let tieSecond = prepareSecondInnings(first, 'aus-1', 'aus-2');
    for (let i = 0; i < 6; i++) tieSecond = bowlFair(tieSecond, 'ind-10', 1).state;
    expect(calculateMatchResult(first, tieSecond).status).toBe('TIE');

    let lossSecond = prepareSecondInnings(first, 'aus-1', 'aus-2');
    for (let i = 0; i < 6; i++) lossSecond = bowlFair(lossSecond, 'ind-10', 0).state;
    expect(calculateMatchResult(first, lossSecond)).toMatchObject({
      status: 'WIN_BY_RUNS',
      winnerTeamCode: 'IND',
      marginRuns: 6,
    });

    // Validation rejections
    const fresh = startFirstInnings();
    expect(() => bowlFair(fresh, 'aus-9', Number.NaN)).toThrow(/non-negative safe integer/);
    expect(() => bowlFair(fresh, 'aus-9', Number.POSITIVE_INFINITY)).toThrow(/non-negative safe integer/);
    expect(() => bowlFair(fresh, 'aus-9', -1)).toThrow(/non-negative safe integer/);
    expect(() => bowlFair(fresh, 'aus-9', 1.5)).toThrow(/non-negative safe integer/);
    expect(() => bowlFair(fresh, 'ind-1', 0)).toThrow(/bowling team/);
    expect(() =>
      applyDelivery(fresh, { extraType: 'NONE', bowlerId: 'aus-9', battingRuns: 0, seq: 5n }),
    ).not.toThrow();

    const seqState = applyDelivery(fresh, {
      extraType: 'NONE',
      bowlerId: 'aus-9',
      battingRuns: 0,
      seq: 5n,
    }).state;
    expect(() =>
      applyDelivery(seqState, { extraType: 'NONE', bowlerId: 'aus-9', battingRuns: 0, seq: 5n }),
    ).toThrow(/greater than lastSeq/);
    expect(() =>
      applyDelivery(seqState, { extraType: 'NONE', bowlerId: 'aus-9', battingRuns: 0, seq: 4n }),
    ).toThrow(/greater than lastSeq/);

    // Invalid duplicate opening batter
    expect(() =>
      createInningsState({
        inningsNumber: 1,
        battingTeam: TEAM_IND,
        bowlingTeam: TEAM_AUS,
        strikerId: 'ind-1',
        nonStrikerId: 'ind-1',
      }),
    ).toThrow(/distinct/);

    // Tenth-wicket all-out
    let allOutState = createInningsState({
      inningsNumber: 1,
      battingTeam: TEAM_IND,
      bowlingTeam: TEAM_AUS,
      strikerId: 'ind-1',
      nonStrikerId: 'ind-2',
    });
    const order: DeliveryInput[] = [];
    for (let w = 0; w < 10; w++) {
      const bowlerId = w < 6 ? 'aus-9' : 'aus-11';
      const incomingBatterId = w < 9 ? `ind-${w + 3}` : undefined;
      order.push({
        extraType: 'NONE',
        bowlerId,
        battingRuns: 0,
        wicket: { type: 'BOWLED', dismissedRole: 'STRIKER' },
        incomingBatterId,
      });
    }
    for (const d of order) {
      allOutState = applyDelivery(allOutState, d).state;
    }
    expect(allOutState.status).toBe('COMPLETED');
    expect(allOutState.endReason).toBe('ALL_OUT');
    expect(allOutState.wickets).toBe(10);
    verifyInningsInvariants(allOutState);
  });

  it('enforces wide HIT_WICKET, MCC Law 16.6 winning-delivery rules, and dead-ball wicket checks', () => {
    const start = startFirstInnings();

    // MCC Law 35.2: HIT_WICKET is NOT permitted on a wide ball
    expect(() =>
      applyDelivery(start, {
        extraType: 'WIDE',
        bowlerId: 'aus-9',
        wicket: { type: 'HIT_WICKET', dismissedRole: 'STRIKER' },
        incomingBatterId: 'ind-3',
      }),
    ).toThrow(/not permitted on a wide ball/);

    // Dead-ball checks on non-RUN_OUT dismissals
    expect(() =>
      applyDelivery(start, {
        extraType: 'NONE',
        bowlerId: 'aus-9',
        battingRuns: 1,
        wicket: { type: 'BOWLED', dismissedRole: 'STRIKER' },
        incomingBatterId: 'ind-3',
      }),
    ).toThrow(/Cannot score batting runs/);

    expect(() =>
      applyDelivery(start, {
        extraType: 'NONE',
        bowlerId: 'aus-9',
        battingRuns: 0,
        completedRuns: 1,
        wicket: { type: 'LBW', dismissedRole: 'STRIKER' },
        incomingBatterId: 'ind-3',
      }),
    ).toThrow(/Cannot record completedRuns/);

    expect(() =>
      applyDelivery(start, {
        extraType: 'WIDE',
        bowlerId: 'aus-9',
        additionalRuns: 1,
        wicket: { type: 'STUMPED', dismissedRole: 'STRIKER' },
        incomingBatterId: 'ind-3',
      }),
    ).toThrow(/additional wide runs/);

    // Run-out after 1 completed run swaps ends first, then replaces dismissed player's end
    const runOutAfter1 = applyDelivery(start, {
      extraType: 'NONE',
      bowlerId: 'aus-9',
      battingRuns: 1,
      completedRuns: 1,
      wicket: { type: 'RUN_OUT', dismissedRole: 'STRIKER' },
      incomingBatterId: 'ind-3',
    });
    // Before run-out: ind-1 struck, completed 1 run so ind-1 moved to non-striker's end, ind-2 to striker's end.
    // Replacing dismissed ind-1 places ind-3 at the non-striker's end while ind-2 stays on strike!
    expect(runOutAfter1.state.strikerId).toBe('ind-2');
    expect(runOutAfter1.state.nonStrikerId).toBe('ind-3');

    // Final-ball wicket (6th legal ball) swaps ends cleanly
    let overEnd = startFirstInnings();
    for (let i = 0; i < 5; i++) overEnd = bowlFair(overEnd, 'aus-9', 0).state;
    const ball6Wkt = applyDelivery(overEnd, {
      extraType: 'NONE',
      bowlerId: 'aus-9',
      battingRuns: 0,
      wicket: { type: 'BOWLED', dismissedRole: 'STRIKER' },
      incomingBatterId: 'ind-3',
    });
    expect(ball6Wkt.completedOver?.wickets).toBe(1);
    expect(ball6Wkt.state.strikerId).toBe('ind-2');
    expect(ball6Wkt.state.nonStrikerId).toBe('ind-3');

    // Chase winning-delivery edge cases (target = 5, current = 4 -> 1 run needed)
    const chaseBase = createInningsState({
      inningsNumber: 2,
      battingTeam: TEAM_AUS,
      bowlingTeam: TEAM_IND,
      strikerId: 'aus-1',
      nonStrikerId: 'aus-2',
      targetRuns: 5,
      config: { maxOvers: 1, maxWickets: 10, legalBallsPerOver: 6, maxOversPerBowler: 1 },
    });
    const oneShort = applyDelivery(chaseBase, {
      extraType: 'NONE',
      bowlerId: 'ind-10',
      battingRuns: 4,
      isBoundary: true,
    }).state;

    // 1. Automatic NO_BALL penalty wins immediately; extra bat runs or wicket must be rejected!
    expect(() =>
      applyDelivery(oneShort, { extraType: 'NO_BALL', bowlerId: 'ind-10', battingRuns: 4, isBoundary: true }),
    ).toThrow(/already wins the match/);
    expect(() =>
      applyDelivery(oneShort, {
        extraType: 'WIDE',
        bowlerId: 'ind-10',
        wicket: { type: 'STUMPED', dismissedRole: 'STRIKER' },
        incomingBatterId: 'aus-3',
      }),
    ).toThrow(/already wins the match/);
    const nbWin = applyDelivery(oneShort, { extraType: 'NO_BALL', bowlerId: 'ind-10' });
    expect(nbWin.inningsCompleted).toBe(true);
    expect(nbWin.voidedOver?.status).toBe('VOIDED');

    // 2. Chase won by SINGLE, BYE, LEG_BYE, and on 6th legal ball (COMPLETED over, NOT VOIDED!)
    const singleWin = applyDelivery(oneShort, { extraType: 'NONE', bowlerId: 'ind-10', battingRuns: 1 });
    expect(singleWin.inningsCompleted).toBe(true);
    expect(singleWin.state.endReason).toBe('TARGET_REACHED');

    const byeWin = applyDelivery(oneShort, { extraType: 'BYE', bowlerId: 'ind-10', extraRuns: 1 });
    expect(byeWin.inningsCompleted).toBe(true);

    const legByeWin = applyDelivery(oneShort, { extraType: 'LEG_BYE', bowlerId: 'ind-10', extraRuns: 1 });
    expect(legByeWin.inningsCompleted).toBe(true);

    // Run-out on winning run rejected (MCC Law 16.6)
    expect(() =>
      applyDelivery(oneShort, {
        extraType: 'NONE',
        bowlerId: 'ind-10',
        battingRuns: 1,
        wicket: { type: 'RUN_OUT', dismissedRole: 'STRIKER' },
        incomingBatterId: 'aus-3',
      }),
    ).toThrow(/already achieves the chase target/);

    let sixthBallChase = oneShort;
    for (let i = 0; i < 4; i++) sixthBallChase = bowlFair(sixthBallChase, 'ind-10', 0).state;
    const ball6Win = bowlFair(sixthBallChase, 'ind-10', 4, true);
    expect(ball6Win.inningsCompleted).toBe(true);
    expect(ball6Win.completedOver).toMatchObject({ overNumber: 1, status: 'COMPLETED', totalRuns: 8, actualBucket: '6-10' });
    expect(ball6Win.voidedOver).toBeNull();
  });

  it('rejects malformed runtime values and preserves input state immutability', () => {
    const base = startFirstInnings();
    const snapshot = structuredClone(base);

    const invalidInputs: unknown[] = [
      null,
      { extraType: 'BOGUS', bowlerId: 'aus-9' },
      { extraType: 'NONE', bowlerId: '', battingRuns: 0 },
      { extraType: 'NONE', bowlerId: 'aus-9', battingRuns: 1e25 },
      { extraType: 'NONE', bowlerId: 'aus-9', battingRuns: 4, isBoundary: 'yes' },
      { extraType: 'NONE', bowlerId: 'aus-9', battingRuns: 0, incomingBatterId: 'ind-3' },
      { extraType: 'NONE', bowlerId: 'aus-9', battingRuns: 0, wicket: 'BOWLED' },
      {
        extraType: 'NONE',
        bowlerId: 'aus-9',
        battingRuns: 0,
        wicket: { type: 'RUN_OUT', dismissedRole: 'INVALID_ROLE' },
        incomingBatterId: 'ind-3',
      },
    ];

    for (const bad of invalidInputs) {
      expect(() => applyDelivery(base, bad as DeliveryInput)).toThrow();
    }

    // Original state must remain bit-for-bit identical after every rejected delivery
    expect(base).toStrictEqual(snapshot);
  });
});
