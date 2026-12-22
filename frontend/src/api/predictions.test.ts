import { describe, expect, it } from 'vitest';
import {
  formatPointsLabel,
  shouldAcceptRequest,
  submitPredictionRequest,
} from './predictions';
import { applyIncomingBall, parseServerStreamEvent, type StreamReducerState } from '../services/websocket';
import type { BallEvent } from '../types/realtime';

describe('frontend predictions & realtime leaderboard helpers', () => {
  it('guards stale responses and formats points cleanly', () => {
    expect(shouldAcceptRequest(3, 3)).toBe(true);
    expect(shouldAcceptRequest(2, 3)).toBe(false);
    expect(formatPointsLabel('PENDING', null)).toBe('Pending');
    expect(formatPointsLabel('VOIDED', 0)).toBe('Voided (0 pts)');
    expect(formatPointsLabel('SETTLED', 10)).toBe('10 pts');
    expect(formatPointsLabel('SETTLED', 3)).toBe('3 pts');
    expect(formatPointsLabel('SETTLED', 0)).toBe('0 pts');
  });

  it('parses leaderboard.updated events strictly without touching ball sequence state', () => {
    const evt = parseServerStreamEvent(
      JSON.stringify({
        type: 'leaderboard.updated',
        matchId: 'demo',
        cycleNumber: 2,
        innings: 1,
        over: 4,
        status: 'COMPLETED',
        settledThroughSeq: 24,
      }),
    );
    expect(evt?.type).toBe('leaderboard.updated');

    // Invalid leaderboard.updated rejected
    expect(
      parseServerStreamEvent(JSON.stringify({ type: 'leaderboard.updated', matchId: 'demo' })),
    ).toBeNull();

    // Ball reducer remains strictly unaffected by non-ball events
    const state: StreamReducerState = {
      lastAppliedSeq: 23,
      recentBalls: [],
      latestCycleNumber: 2,
      latestInningsNumber: 1,
      latestScore: null,
      gapDetected: false,
    };
    const nextBall: BallEvent = {
      type: 'ball',
      seq: 24,
      matchId: 'demo',
      cycleNumber: 2,
      innings: 1,
      over: 4,
      ballInOver: 6,
      deliveryIndexInOver: 6,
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
      batter: 'A',
      nonStriker: 'B',
      bowler: 'C',
      dismissedPlayer: null,
      eventCode: '1',
      description: '3.6 C to A, 1 run',
      commentary: null,
      score: { runs: 30, wickets: 1, overs: '4.0', legalBalls: 24, runRate: 7.5 },
      createdAt: '2026-12-22T12:00:00.000Z',
    };
    expect(applyIncomingBall(state, nextBall).kind).toBe('applied');
  });

  it('surfaces server error codes on conflict responses from submitPredictionRequest', async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ error: 'Over already locked', code: 'OVER_LOCKED' }), {
        status: 409,
        headers: { 'Content-Type': 'application/json' },
      });

    await expect(
      submitPredictionRequest(
        'demo',
        'jwt-token',
        { innings: 1, over: 2, bucket: '6-10', expectedCycleNumber: 1 },
        mockFetch,
      ),
    ).rejects.toMatchObject({ status: 409, code: 'OVER_LOCKED' });
  });
});
