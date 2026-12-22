import { describe, expect, it } from 'vitest';
import type { BallDelivery } from '../generated/prisma/client.js';
import {
  applyDelivery,
  createInningsState,
  replayInnings,
  verifyInningsInvariants,
} from '../modules/scoring/index.js';
import {
  fromBallDeliveryRow,
  generateNextDelivery,
  toBallDeliveryCreateData,
} from '../modules/simulator/index.js';
import { TEAM_AUS, TEAM_IND } from './scoring.test-fixtures.js';

function createSeededRandom(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (1664525 * s + 1013904223) >>> 0;
    return s / 0x1_0000_0000;
  };
}

describe('simulator delivery generator & lossless persistence mapping', () => {
  it('generates valid deliveries across 10 full seeded T20 innings without errors', () => {
    const rand = createSeededRandom(2026);
    let totalBalls = 0;

    for (let i = 0; i < 10; i++) {
      let state = createInningsState({
        inningsNumber: 1,
        battingTeam: TEAM_IND,
        bowlingTeam: TEAM_AUS,
        strikerId: 'ind-1',
        nonStrikerId: 'ind-2',
      });
      while (state.status === 'LIVE') {
        const gen = generateNextDelivery(state, rand);
        const outcome = applyDelivery(state, gen.input);
        state = outcome.state;
        verifyInningsInvariants(state);
        totalBalls += 1;
      }
    }

    expect(totalBalls).toBeGreaterThan(800);
  });

  it('respects MCC Law 16.6 when 1 run wins on wide/no-ball', () => {
    const base = createInningsState({
      inningsNumber: 2,
      battingTeam: TEAM_AUS,
      bowlingTeam: TEAM_IND,
      strikerId: 'aus-1',
      nonStrikerId: 'aus-2',
      targetRuns: 5,
    });
    const oneShort = applyDelivery(base, {
      extraType: 'NONE',
      bowlerId: 'ind-10',
      battingRuns: 4,
      isBoundary: true,
    }).state;

    const rand = createSeededRandom(99);
    for (let i = 0; i < 200; i++) {
      const gen = generateNextDelivery(oneShort, rand);
      const outcome = applyDelivery(oneShort, gen.input);
      verifyInningsInvariants(outcome.state);
    }
  });

  it('round-trips every delivery type losslessly through persistence mapper and replay', () => {
    const initial = createInningsState({
      inningsNumber: 1,
      battingTeam: TEAM_IND,
      bowlingTeam: TEAM_AUS,
      strikerId: 'ind-1',
      nonStrikerId: 'ind-2',
    });

    const script = [
      { input: { extraType: 'NONE' as const, bowlerId: 'aus-9', battingRuns: 4, isBoundary: true }, completedRuns: 0, incomingBatterId: null },
      { input: { extraType: 'WIDE' as const, bowlerId: 'aus-9', additionalRuns: 1 }, completedRuns: 1, incomingBatterId: null },
      { input: { extraType: 'NO_BALL' as const, bowlerId: 'aus-9', byeRuns: 2 }, completedRuns: 2, incomingBatterId: null },
      { input: { extraType: 'NO_BALL' as const, bowlerId: 'aus-9', battingRuns: 4, isBoundary: true }, completedRuns: 0, incomingBatterId: null },
      { input: { extraType: 'NONE' as const, bowlerId: 'aus-9', battingRuns: 0, wicket: { type: 'RUN_OUT' as const, dismissedRole: 'NON_STRIKER' as const }, incomingBatterId: 'ind-3' }, completedRuns: 0, incomingBatterId: 'ind-3' },
      { input: { extraType: 'NONE' as const, bowlerId: 'aus-9', battingRuns: 0, wicket: { type: 'HIT_WICKET' as const, dismissedRole: 'STRIKER' as const }, incomingBatterId: 'ind-4' }, completedRuns: 0, incomingBatterId: 'ind-4' },
      { input: { extraType: 'LEG_BYE' as const, bowlerId: 'aus-9', extraRuns: 1 }, completedRuns: 1, incomingBatterId: null },
    ];

    let state = initial;
    const fakeRows: BallDelivery[] = [];
    let seq = 1n;

    for (const step of script) {
      const outcome = applyDelivery(state, { ...step.input, seq });
      const createData = toBallDeliveryCreateData({
        matchId: 'demo',
        matchCycleId: 'cycle-1',
        inningsId: 'inn-1',
        seq,
        delivery: outcome.delivery,
        completedRuns: step.completedRuns,
        incomingBatterId: step.incomingBatterId,
      });
      fakeRows.push({
        id: `b-${seq.toString()}`,
        ...createData,
        createdAt: new Date(),
      } as BallDelivery);
      state = outcome.state;
      seq += 1n;
    }

    const replayed = replayInnings(initial, fakeRows.map(fromBallDeliveryRow));
    expect(replayed.state).toStrictEqual(state);
    verifyInningsInvariants(replayed.state);
  });
});
