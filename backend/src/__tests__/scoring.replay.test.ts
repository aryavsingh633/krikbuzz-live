import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import {
  applyDelivery,
  calculateMatchResult,
  createInningsState,
  prepareSecondInnings,
  replayInnings,
  verifyInningsInvariants,
  type DeliveryInput,
} from '../modules/scoring/index.js';
import { TEAM_AUS, TEAM_IND } from './scoring.test-fixtures.js';

/** Small deterministic LCG PRNG solely for invariant fuzz testing (zero external dependencies). */
function createSeededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

describe('deterministic replay, full T20 match fixture & local timing', () => {
  it('scores a complete deterministic 20-over T20 match matching independent calculations', () => {
    // Independently designed IND innings (20 overs = 120 legal balls):
    // 5 bowlers rotate cleanly (4 overs each): aus-9, aus-11, aus-8, aus-10, aus-4
    // Every odd over: 6 x 1 run (= 6 runs/over, bucket 6-10) x 10 overs = 60 runs
    // Every even over: 4(boundary), 0, 2, 0, 6(boundary), 0 (= 12 runs/over, bucket 11+) x 10 overs = 120 runs
    // Plus 2 extras in over 1 (1 wide, 1 no-ball penalty) -> IND total = 182/0 (20.0 overs)
    const indBowlers = ['aus-9', 'aus-11', 'aus-8', 'aus-10', 'aus-4'];
    const indDeliveries: DeliveryInput[] = [];
    let seq = 1n;

    for (let over = 1; over <= 20; over++) {
      const bowlerId = indBowlers[(over - 1) % indBowlers.length]!;
      if (over === 1) {
        indDeliveries.push({ extraType: 'WIDE', bowlerId, seq: seq++ });
        indDeliveries.push({ extraType: 'NO_BALL', bowlerId, seq: seq++ });
      }
      if (over % 2 === 1) {
        for (let b = 0; b < 6; b++) {
          indDeliveries.push({ extraType: 'NONE', bowlerId, battingRuns: 1, seq: seq++ });
        }
      } else {
        indDeliveries.push({ extraType: 'NONE', bowlerId, battingRuns: 4, isBoundary: true, seq: seq++ });
        indDeliveries.push({ extraType: 'NONE', bowlerId, battingRuns: 0, seq: seq++ });
        indDeliveries.push({ extraType: 'NONE', bowlerId, battingRuns: 2, seq: seq++ });
        indDeliveries.push({ extraType: 'NONE', bowlerId, battingRuns: 0, seq: seq++ });
        indDeliveries.push({ extraType: 'NONE', bowlerId, battingRuns: 6, isBoundary: true, seq: seq++ });
        indDeliveries.push({ extraType: 'NONE', bowlerId, battingRuns: 0, seq: seq++ });
      }
    }

    const firstInit = createInningsState({
      inningsNumber: 1,
      battingTeam: TEAM_IND,
      bowlingTeam: TEAM_AUS,
      strikerId: 'ind-1',
      nonStrikerId: 'ind-2',
    });

    const replay1 = replayInnings(firstInit, indDeliveries);
    const replay2 = replayInnings(firstInit, indDeliveries);
    expect(replay1.state).toStrictEqual(replay2.state);
    verifyInningsInvariants(replay1.state);

    // Independently verified expectations:
    expect(replay1.state.status).toBe('COMPLETED');
    expect(replay1.state.totalRuns).toBe(182);
    expect(replay1.state.wickets).toBe(0);
    expect(replay1.state.legalBalls).toBe(120);
    expect(replay1.state.extras).toStrictEqual({ wides: 1, noBalls: 1, byes: 0, legByes: 0, total: 2 });
    expect(replay1.overResults).toHaveLength(20);
    expect(replay1.overResults[0]).toMatchObject({ overNumber: 1, totalRuns: 8, actualBucket: '6-10', status: 'COMPLETED' });
    expect(replay1.overResults[1]).toMatchObject({ overNumber: 2, totalRuns: 12, actualBucket: '11+', status: 'COMPLETED' });
    expect(replay1.state.batters['ind-1']!.runs + replay1.state.batters['ind-2']!.runs).toBe(180);

    // AUS chase (target = 183):
    // 10 wickets fall? No: 120 legal balls, 1 run each ball -> 120/0 (loses by 62 runs)
    const indBowlerRotation = ['ind-10', 'ind-11', 'ind-9', 'ind-6', 'ind-7'];
    const ausDeliveries: DeliveryInput[] = [];
    for (let over = 1; over <= 20; over++) {
      const bowlerId = indBowlerRotation[(over - 1) % indBowlerRotation.length]!;
      for (let b = 0; b < 6; b++) {
        ausDeliveries.push({ extraType: 'NONE', bowlerId, battingRuns: 1, seq: seq++ });
      }
    }

    const secondInit = prepareSecondInnings(replay1.state, 'aus-1', 'aus-2');
    expect(secondInit.targetRuns).toBe(183);
    const secondReplay = replayInnings(secondInit, ausDeliveries);
    verifyInningsInvariants(secondReplay.state);

    expect(secondReplay.state.totalRuns).toBe(120);
    expect(secondReplay.state.legalBalls).toBe(120);
    expect(secondReplay.state.lastSeq).toBe(242n); // Monotonic across innings!

    const result = calculateMatchResult(replay1.state, secondReplay.state);
    expect(result).toStrictEqual({
      status: 'WIN_BY_RUNS',
      winnerTeamId: TEAM_IND.id,
      winnerTeamCode: 'IND',
      marginRuns: 62,
      summary: 'IND won by 62 runs',
    });
  });

  it('maintains every invariant across 40 deterministic seeded innings and measures local throughput', () => {
    const rand = createSeededRandom(42);
    const bowlers = ['aus-9', 'aus-11', 'aus-8', 'aus-10', 'aus-4', 'aus-5'];
    let totalDeliveries = 0;
    const start = performance.now();

    for (let trial = 0; trial < 40; trial++) {
      let state = createInningsState({
        inningsNumber: 1,
        battingTeam: TEAM_IND,
        bowlingTeam: TEAM_AUS,
        strikerId: 'ind-1',
        nonStrikerId: 'ind-2',
      });
      let nextBatterIdx = 3;
      let activeBowler = bowlers[0]!;
      let seq = 1n;

      const recorded: DeliveryInput[] = [];
      const initial = state;

      while (state.status === 'LIVE') {
        if (state.currentOver.deliveryCount === 0) {
          const candidates = bowlers.filter(
            (id) => id !== state.previousBowlerId && state.bowlers[id]!.legalBalls < 24,
          );
          activeBowler = candidates[Math.floor(rand() * candidates.length)]!;
        }

        const r = rand();
        let delivery: DeliveryInput;
        if (r < 0.06) {
          delivery = { extraType: 'WIDE', bowlerId: activeBowler, additionalRuns: r < 0.01 ? 1 : 0, seq: seq++ };
        } else if (r < 0.1) {
          delivery = { extraType: 'NO_BALL', bowlerId: activeBowler, battingRuns: r < 0.08 ? 4 : 1, isBoundary: r < 0.08, seq: seq++ };
        } else if (r < 0.13) {
          delivery = { extraType: 'BYE', bowlerId: activeBowler, extraRuns: 1, seq: seq++ };
        } else if (r < 0.16) {
          delivery = { extraType: 'LEG_BYE', bowlerId: activeBowler, extraRuns: 1, seq: seq++ };
        } else if (r < 0.21 && !state.freeHit) {
          const incomingBatterId = nextBatterIdx <= 11 ? `ind-${nextBatterIdx++}` : undefined;
          delivery = {
            extraType: 'NONE',
            bowlerId: activeBowler,
            battingRuns: 0,
            wicket: { type: 'CAUGHT', dismissedRole: 'STRIKER' },
            incomingBatterId,
            seq: seq++,
          };
        } else if (r < 0.35) {
          delivery = { extraType: 'NONE', bowlerId: activeBowler, battingRuns: 4, isBoundary: true, seq: seq++ };
        } else if (r < 0.42) {
          delivery = { extraType: 'NONE', bowlerId: activeBowler, battingRuns: 6, isBoundary: true, seq: seq++ };
        } else {
          delivery = { extraType: 'NONE', bowlerId: activeBowler, battingRuns: Math.floor(rand() * 3), seq: seq++ };
        }

        recorded.push(delivery);
        state = applyDelivery(state, delivery).state;
        verifyInningsInvariants(state);
        totalDeliveries += 1;
      }

      const replayed = replayInnings(initial, recorded);
      expect(replayed.state).toStrictEqual(state);
    }

    const elapsedMs = performance.now() - start;
    console.info(
      `[scoring-benchmark] ${totalDeliveries} deliveries scored + verified in ${elapsedMs.toFixed(1)}ms (node ${process.version}, local dev machine — not a prod SLA)`,
    );
    expect(totalDeliveries).toBeGreaterThan(2000);
  });
});
