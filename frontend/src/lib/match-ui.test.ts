import { describe, expect, it } from 'vitest';
import type { BallEvent } from '../types/realtime';
import { getNextTabIndex, getSafeRedirectPath, groupRecentOvers } from './match-ui';

function makeBall(overrides: Partial<BallEvent> & Pick<BallEvent, 'seq' | 'over'>): BallEvent {
  return {
    type: 'ball',
    matchId: 'demo',
    cycleNumber: 1,
    innings: 1,
    ballInOver: 1,
    deliveryIndexInOver: 1,
    isLegal: true,
    battingRuns: 1,
    extraType: 'NONE',
    extraRuns: 0,
    wideRuns: 0,
    noBallRuns: 0,
    byeRuns: 0,
    legByeRuns: 0,
    totalRuns: 1,
    isBoundary: false,
    completedRuns: 1,
    isWicket: false,
    wicketType: null,
    batter: 'Batter A',
    nonStriker: 'Batter B',
    bowler: 'Bowler X',
    dismissedPlayer: null,
    eventCode: '1',
    description: 'Single taken',
    commentary: null,
    score: { runs: 10, wickets: 0, overs: '1.0', legalBalls: 6, runRate: 10 },
    createdAt: '2026-12-23T00:00:00.000Z',
    ...overrides,
  };
}

describe('match-ui pure helpers', () => {
  it('groups newest-first deliveries into newest-first overs with chronological ball order', () => {
    const recentBalls = [
      makeBall({ seq: 8, over: 2, totalRuns: 4, eventCode: '4' }),
      makeBall({ seq: 7, over: 2, totalRuns: 0, isWicket: true, eventCode: 'W' }),
      makeBall({ seq: 6, over: 1, totalRuns: 6, eventCode: '6' }),
      makeBall({ seq: 5, over: 1, totalRuns: 1, eventCode: '1' }),
    ];

    const groups = groupRecentOvers(recentBalls, 4);
    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({ over: 2, totalRuns: 4, wickets: 1 });
    expect(groups[0]!.deliveries.map((d) => d.seq)).toStrictEqual([7, 8]);
    expect(groups[1]).toMatchObject({ over: 1, totalRuns: 7, wickets: 0 });
    expect(groups[1]!.deliveries.map((d) => d.seq)).toStrictEqual([5, 6]);
  });

  it('respects maxOvers limit', () => {
    const balls = [
      makeBall({ seq: 3, over: 3 }),
      makeBall({ seq: 2, over: 2 }),
      makeBall({ seq: 1, over: 1 }),
    ];
    expect(groupRecentOvers(balls, 2).map((g) => g.over)).toStrictEqual([3, 2]);
  });

  it('computes WAI-ARIA horizontal tab keyboard navigation with wraparound', () => {
    expect(getNextTabIndex(0, 6, 'ArrowRight')).toBe(1);
    expect(getNextTabIndex(5, 6, 'ArrowRight')).toBe(0);
    expect(getNextTabIndex(0, 6, 'ArrowLeft')).toBe(5);
    expect(getNextTabIndex(3, 6, 'Home')).toBe(0);
    expect(getNextTabIndex(2, 6, 'End')).toBe(5);
    expect(getNextTabIndex(2, 6, 'Enter')).toBeNull();
  });

  it('allows only safe relative redirect paths after login', () => {
    expect(getSafeRedirectPath({ from: '/matches/demo' })).toBe('/matches/demo');
    expect(getSafeRedirectPath({ from: '/admin' })).toBe('/admin');
    expect(getSafeRedirectPath({ from: '//evil.com' })).toBe('/');
    expect(getSafeRedirectPath({ from: 'https://evil.com' })).toBe('/');
    expect(getSafeRedirectPath(null)).toBe('/');
  });
});
