import { describe, expect, it } from 'vitest';
import {
  computeEligibleWindow,
  scorePredictionBucket,
  scorePredictionFromRuns,
  validateSubmitPredictionBody,
} from '../modules/predictions/index.js';
import type { PredictionBucket } from '../modules/scoring/index.js';

describe('predictions pure scoring, eligibility & runtime validation', () => {
  it('scores all 9 predicted-vs-actual bucket combinations accurately', () => {
    const cases: Array<[PredictionBucket, PredictionBucket, 10 | 3 | 0]> = [
      ['0-5', '0-5', 10],
      ['0-5', '6-10', 3],
      ['0-5', '11+', 0],
      ['6-10', '0-5', 3],
      ['6-10', '6-10', 10],
      ['6-10', '11+', 3],
      ['11+', '0-5', 0],
      ['11+', '6-10', 3],
      ['11+', '11+', 10],
    ];
    for (const [predicted, actual, expected] of cases) {
      expect(scorePredictionBucket(predicted, actual)).toBe(expected);
    }
  });

  it('handles bucket boundary run totals and rejects invalid runtime inputs', () => {
    expect(scorePredictionFromRuns('0-5', 0)).toEqual({ actualBucket: '0-5', pointsAwarded: 10 });
    expect(scorePredictionFromRuns('0-5', 5)).toEqual({ actualBucket: '0-5', pointsAwarded: 10 });
    expect(scorePredictionFromRuns('0-5', 6)).toEqual({ actualBucket: '6-10', pointsAwarded: 3 });
    expect(scorePredictionFromRuns('6-10', 10)).toEqual({ actualBucket: '6-10', pointsAwarded: 10 });
    expect(scorePredictionFromRuns('11+', 11)).toEqual({ actualBucket: '11+', pointsAwarded: 10 });
    expect(scorePredictionFromRuns('0-5', 36)).toEqual({ actualBucket: '11+', pointsAwarded: 0 });

    expect(() => scorePredictionBucket('99+' as PredictionBucket, '0-5')).toThrow();
    expect(() => scorePredictionBucket('0-5', 'bad' as PredictionBucket)).toThrow();
    expect(() => scorePredictionFromRuns('0-5', -1)).toThrow();
    expect(() => scorePredictionFromRuns('0-5', 4.5)).toThrow();
  });

  it('computes eligible upcoming over cleanly across starts, extras locks, innings & cycle ends', () => {
    // 0.0 before any ball -> over 1 is OPEN
    expect(
      computeEligibleWindow({
        cycleNumber: 1,
        cycleStatus: 'LIVE',
        inningsNumber: 1,
        inningsStatus: 'LIVE',
        legalBalls: 0,
        maxOvers: 20,
        currentOverHasAnyDelivery: false,
      }),
    ).toEqual({
      currentOver: 1,
      currentOverLocked: false,
      eligible: { cycleNumber: 1, innings: 1, over: 1, status: 'OPEN' },
    });

    // 0.0 after WIDE (still 0 legalBalls, but delivery exists!) -> over 1 LOCKED, over 2 OPEN
    expect(
      computeEligibleWindow({
        cycleNumber: 1,
        cycleStatus: 'LIVE',
        inningsNumber: 1,
        inningsStatus: 'LIVE',
        legalBalls: 0,
        maxOvers: 20,
        currentOverHasAnyDelivery: true,
      }),
    ).toEqual({
      currentOver: 1,
      currentOverLocked: true,
      eligible: { cycleNumber: 1, innings: 1, over: 2, status: 'OPEN' },
    });

    // Innings 1 final over started -> Innings 2 over 1 is OPEN
    expect(
      computeEligibleWindow({
        cycleNumber: 1,
        cycleStatus: 'LIVE',
        inningsNumber: 1,
        inningsStatus: 'LIVE',
        legalBalls: 114,
        maxOvers: 20,
        currentOverHasAnyDelivery: true,
      }).eligible,
    ).toEqual({ cycleNumber: 1, innings: 2, over: 1, status: 'OPEN' });

    // Innings 2 final over started -> null (cycle ending)
    expect(
      computeEligibleWindow({
        cycleNumber: 1,
        cycleStatus: 'LIVE',
        inningsNumber: 2,
        inningsStatus: 'LIVE',
        legalBalls: 114,
        maxOvers: 20,
        currentOverHasAnyDelivery: true,
      }).eligible,
    ).toBeNull();
  });

  it('validates prediction payloads strictly and blocks mass-assignment fields', () => {
    expect(validateSubmitPredictionBody({ innings: 1, over: 2, bucket: '6-10' })).toEqual({
      innings: 1,
      over: 2,
      bucket: '6-10',
    });
    expect(
      validateSubmitPredictionBody({
        innings: 2,
        over: 1,
        bucket: '11+',
        expectedCycleNumber: 3,
      }),
    ).toEqual({ innings: 2, over: 1, bucket: '11+', expectedCycleNumber: 3 });

    const invalidBodies = [
      null,
      [],
      'str',
      { innings: 1, over: 2 },
      { innings: 3, over: 2, bucket: '6-10' },
      { innings: 1, over: 0, bucket: '6-10' },
      { innings: 1, over: 21, bucket: '6-10' },
      { innings: 1, over: 2.5, bucket: '6-10' },
      { innings: 1, over: 2, bucket: '1-5' },
      { innings: 1, over: 2, bucket: '6-10', userId: 'attacker' },
      { innings: 1, over: 2, bucket: '6-10', pointsAwarded: 10 },
      { innings: 1, over: 2, bucket: '6-10', status: 'SETTLED' },
      { innings: 1, over: 2, bucket: '6-10', actualBucket: '6-10' },
      { innings: 1, over: 2, bucket: '6-10', expectedCycleNumber: 0 },
    ];
    for (const body of invalidBodies) {
      expect(() => validateSubmitPredictionBody(body)).toThrow();
    }
  });
});
