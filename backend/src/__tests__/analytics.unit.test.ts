import { describe, expect, it } from 'vitest';
import {
  buildInningsAnalytics,
  type AnalyticsDeliveryRow,
  type AnalyticsInningsRow,
  type AnalyticsPlayerRow,
} from '../modules/matches/matches.analytics.js';
import { validateCycleQuery } from '../modules/matches/matches.validation.js';

const SQUAD: AnalyticsPlayerRow[] = [
  { id: 'p1', team_id: 't1', name: 'Batter One', batting_order: 1 },
  { id: 'p2', team_id: 't1', name: 'Batter Two', batting_order: 2 },
  { id: 'p3', team_id: 't1', name: 'Batter Three', batting_order: 3 },
  { id: 'p4', team_id: 't1', name: 'Batter Four', batting_order: 4 },
];

function makeInnings(overrides: Partial<AnalyticsInningsRow> = {}): AnalyticsInningsRow {
  return {
    id: 'inn1',
    innings_number: 1,
    status: 'LIVE',
    batting_team_id: 't1',
    batting_team_code: 'IND',
    batting_team_name: 'India',
    bowling_team_code: 'AUS',
    bowling_team_name: 'Australia',
    total_runs: 0,
    wickets: 0,
    legal_balls: 0,
    target_runs: null,
    extras_total: 0,
    wides: 0,
    no_balls: 0,
    byes: 0,
    leg_byes: 0,
    striker_id: 'p1',
    non_striker_id: 'p2',
    current_bowler_id: 'b1',
    ...overrides,
  };
}

function makeDelivery(overrides: Partial<AnalyticsDeliveryRow> = {}): AnalyticsDeliveryRow {
  return {
    innings_id: 'inn1',
    seq: 1n,
    over_number: 1,
    is_legal: true,
    batter_id: 'p1',
    batter_name: 'Batter One',
    non_striker_id: 'p2',
    non_striker_name: 'Batter Two',
    bowler_id: 'b1',
    bowler_name: 'Bowler One',
    batting_runs: 0,
    extra_type: 'NONE',
    extra_runs: 0,
    wide_runs: 0,
    no_ball_runs: 0,
    total_runs: 0,
    is_boundary: false,
    is_wicket: false,
    wicket_type: null,
    dismissed_player_id: null,
    dismissed_player_name: null,
    score_runs_after: 0,
    score_wickets_after: 0,
    legal_balls_after: 1,
    ...overrides,
  };
}

describe('Phase UI-4 — Backend Analytics Unit Tests', () => {
  it('validates cycle query parameter strictly', () => {
    expect(validateCycleQuery(undefined)).toBeUndefined();
    expect(validateCycleQuery('1')).toBe(1);
    expect(validateCycleQuery('42')).toBe(42);
    expect(() => validateCycleQuery('')).toThrow();
    expect(() => validateCycleQuery('0')).toThrow();
    expect(() => validateCycleQuery('-1')).toThrow();
    expect(() => validateCycleQuery('1.5')).toThrow();
    expect(() => validateCycleQuery('abc')).toThrow();
    expect(() => validateCycleQuery('1000001')).toThrow();
  });

  it('handles zero legal deliveries safely without NaN or Infinity', () => {
    const res = buildInningsAnalytics({
      innings: makeInnings(),
      deliveries: [],
      battingSquad: SQUAD,
      maxOvers: 20,
    });
    expect(res.summary.overs).toBe('0.0');
    expect(res.summary.runRate).toBe(null);
    expect(res.runsProgression).toHaveLength(1);
    expect(res.runsProgression[0]).toMatchObject({ legalBalls: 0, runs: 0, wickets: 0, runRate: null });
    expect(res.overs).toEqual([]);
    expect(res.phases).toEqual([]);
    expect(res.partnerships).toEqual([]);
    expect(res.didNotBat).toHaveLength(4);
  });

  it('distinguishes real boundaries from 4 leg-byes and tracks wides/no-balls/non-striker run-out', () => {
    const deliveries: AnalyticsDeliveryRow[] = [
      // Real 4
      makeDelivery({
        seq: 1n,
        batting_runs: 4,
        total_runs: 4,
        is_boundary: true,
        score_runs_after: 4,
        legal_balls_after: 1,
      }),
      // Wide (illegal, +1 run)
      makeDelivery({
        seq: 2n,
        is_legal: false,
        extra_type: 'WIDE',
        extra_runs: 1,
        wide_runs: 1,
        total_runs: 1,
        score_runs_after: 5,
        legal_balls_after: 1,
      }),
      // 4 leg-byes (NOT a batter boundary!)
      makeDelivery({
        seq: 3n,
        extra_type: 'LEG_BYE',
        extra_runs: 4,
        total_runs: 4,
        is_boundary: false,
        score_runs_after: 9,
        legal_balls_after: 2,
      }),
      // No-ball + non-striker run-out!
      makeDelivery({
        seq: 4n,
        is_legal: false,
        extra_type: 'NO_BALL',
        extra_runs: 1,
        no_ball_runs: 1,
        total_runs: 1,
        is_wicket: true,
        wicket_type: 'RUN_OUT',
        dismissed_player_id: 'p2',
        dismissed_player_name: 'Batter Two',
        score_runs_after: 10,
        score_wickets_after: 1,
        legal_balls_after: 2,
      }),
      // New partnership p1 + p3 hits a 6
      makeDelivery({
        seq: 5n,
        batter_id: 'p3',
        batter_name: 'Batter Three',
        non_striker_id: 'p1',
        non_striker_name: 'Batter One',
        batting_runs: 6,
        total_runs: 6,
        is_boundary: true,
        score_runs_after: 16,
        score_wickets_after: 1,
        legal_balls_after: 3,
      }),
    ];

    const res = buildInningsAnalytics({
      innings: makeInnings({
        total_runs: 16,
        wickets: 1,
        legal_balls: 3,
        extras_total: 6,
        wides: 1,
        no_balls: 1,
        leg_byes: 4,
      }),
      deliveries,
      battingSquad: SQUAD,
      maxOvers: 20,
    });

    // Strict boundary classification
    expect(res.boundaries).toEqual({
      fours: 1,
      sixes: 1,
      boundaryRuns: 10,
      nonBoundaryRuns: 0,
      extrasTotal: 6,
      totalRuns: 16,
    });

    // Run rate uses legal balls (3), NOT decimal overs: (16 * 6) / 3 = 32.00
    expect(res.summary.runRate).toBe(32);

    // Partial over + played phases only (POWERPLAY only)
    expect(res.overs).toHaveLength(1);
    expect(res.overs[0]).toMatchObject({
      overNumber: 1,
      totalRuns: 16,
      batterRuns: 10,
      extras: 6,
      wickets: 1,
      legalBalls: 3,
      fours: 1,
      sixes: 1,
      status: 'PARTIAL',
    });
    expect(res.phases.map((p) => p.phase)).toEqual(['POWERPLAY']);

    // Wicket on illegal delivery preserves RUN_OUT bowlerCredited = false
    expect(res.wickets).toHaveLength(1);
    expect(res.wickets[0]).toMatchObject({
      batterName: 'Batter Two',
      wicketType: 'RUN_OUT',
      bowlerCredited: false,
      dismissal: 'run out',
      scoreRunsAfter: 10,
    });

    // Partnerships reconcile cleanly to total runs (10 + 6 = 16)
    expect(res.partnerships).toHaveLength(2);
    expect(res.partnerships[0]).toMatchObject({
      order: 1,
      runs: 10,
      legalBalls: 2,
      status: 'COMPLETED',
      dismissedBatterName: 'Batter Two',
    });
    expect(res.partnerships[1]).toMatchObject({
      order: 2,
      runs: 6,
      legalBalls: 1,
      status: 'ACTIVE',
    });

    // Did not bat excludes p1, p2 (out), p3 (came in) -> leaves only p4
    expect(res.didNotBat.map((p) => p.playerId)).toEqual(['p4']);

    // Runs progression final point matches innings total
    expect(res.runsProgression[res.runsProgression.length - 1]!.runs).toBe(16);
  });

  it('computes T20 phase boundaries and rolling 3-over scoring trend accurately', () => {
    const deliveries: AnalyticsDeliveryRow[] = [];
    let seq = 1n;
    let runs = 0;
    let legal = 0;
    // Simulate overs 1..17 with 6 legal deliveries each (1 run per ball) -> 6 runs/over.
    for (let ov = 1; ov <= 17; ov += 1) {
      const ovRuns = ov >= 16 ? 2 : 1; // accelerate in death overs
      for (let b = 1; b <= 6; b += 1) {
        runs += ovRuns;
        legal += 1;
        deliveries.push(
          makeDelivery({
            seq,
            over_number: ov,
            batting_runs: ovRuns,
            total_runs: ovRuns,
            score_runs_after: runs,
            legal_balls_after: legal,
          }),
        );
        seq += 1n;
      }
    }

    const res = buildInningsAnalytics({
      innings: makeInnings({
        innings_number: 2,
        status: 'COMPLETED',
        total_runs: runs,
        legal_balls: legal,
        target_runs: 120,
      }),
      deliveries,
      battingSquad: SQUAD,
      maxOvers: 20,
    });

    expect(res.phases.map((p) => p.phase)).toEqual(['POWERPLAY', 'MIDDLE', 'DEATH']);
    expect(res.phases[0]).toMatchObject({ runs: 36, legalBalls: 36, runRate: 6 });
    expect(res.phases[1]).toMatchObject({ runs: 54, legalBalls: 54, runRate: 6 });
    expect(res.phases[2]).toMatchObject({ runs: 24, legalBalls: 12, runRate: 12 });

    // Rolling 3-over momentum at over 17 covers overs 15 (6r), 16 (12r), 17 (12r) -> 30r / 18 balls = 10.00
    const lastMomentum = res.momentum[res.momentum.length - 1]!;
    expect(lastMomentum).toMatchObject({
      overNumber: 17,
      windowStartOver: 15,
      windowEndOver: 17,
      windowRuns: 30,
      windowLegalBalls: 18,
      rollingRunRate: 10,
    });

    // Run-rate progression reconciles with target
    expect(res.runRateProgression[res.runRateProgression.length - 1]!.requiredRunRate).toBe(
      Math.round(((120 - runs) * 6) / (120 - legal) * 100) / 100,
    );
  });
});
