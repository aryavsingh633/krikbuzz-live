import { describe, expect, it } from 'vitest';
import {
  applyIncomingBall,
  buildMatchWebSocketUrl,
  computeReconnectDelayMs,
  isFutureCursor,
  mergeRefreshedMatchSnapshot,
  parseServerStreamEvent,
  type StreamReducerState,
} from './websocket';
import type { BallEvent, MatchSummary } from '../types/realtime';

function makeBall(seq: number, cycleNumber = 1, innings = 1): BallEvent {
  return {
    type: 'ball',
    seq,
    matchId: 'demo',
    cycleNumber,
    innings,
    over: 1,
    ballInOver: seq,
    deliveryIndexInOver: seq,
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
    batter: 'R. Sharma',
    nonStriker: 'Y. Jaiswal',
    bowler: 'M. Starc',
    dismissedPlayer: null,
    eventCode: '1',
    description: `0.${seq} M. Starc to R. Sharma, 1 run`,
    commentary: null,
    score: {
      runs: seq,
      wickets: 0,
      overs: `0.${seq}`,
      legalBalls: seq,
      runRate: 6,
    },
    createdAt: '2026-12-22T12:00:00.000Z',
  };
}

describe('frontend websocket service helpers', () => {
  it('builds relative same-origin ws/wss URLs with optional since cursor', () => {
    expect(
      buildMatchWebSocketUrl('demo', 42, { protocol: 'http:', host: 'localhost:5173' }),
    ).toBe('ws://localhost:5173/ws?matchId=demo&since=42');

    expect(
      buildMatchWebSocketUrl('demo', 100, { protocol: 'https:', host: 'krikbuzz.example.com' }),
    ).toBe('wss://krikbuzz.example.com/ws?matchId=demo&since=100');

    expect(
      buildMatchWebSocketUrl('demo', null, { protocol: 'http:', host: 'localhost:5173' }),
    ).toBe('ws://localhost:5173/ws?matchId=demo');
  });

  it('computes bounded exponential backoff with jitter', () => {
    expect(computeReconnectDelayMs(0, () => 0.5)).toBe(500);
    expect(computeReconnectDelayMs(1, () => 0.5)).toBe(1000);
    expect(computeReconnectDelayMs(2, () => 0.5)).toBe(2000);
    expect(computeReconnectDelayMs(10, () => 1)).toBe(10_000);
    expect(computeReconnectDelayMs(0, () => 0)).toBe(400);
  });

  it('validates inbound server events and rejects malformed frames', () => {
    const valid = parseServerStreamEvent(JSON.stringify(makeBall(1)));
    expect(valid?.type).toBe('ball');

    const connected = parseServerStreamEvent(
      JSON.stringify({ type: 'connected', matchId: 'demo', latestSeq: 12, replayFrom: 10 }),
    );
    expect(connected?.type).toBe('connected');

    expect(parseServerStreamEvent('not json')).toBeNull();
    expect(parseServerStreamEvent(JSON.stringify({ type: 'ball', seq: 0 }))).toBeNull();
    expect(parseServerStreamEvent(JSON.stringify({ type: 'unknown' }))).toBeNull();
    expect(parseServerStreamEvent(JSON.stringify({ type: 'connected', latestSeq: 1.5 }))).toBeNull();
  });

  it('deduplicates, detects gaps without advancing cursor, bounds feed size, and tracks cycle transitions', () => {
    let state: StreamReducerState = {
      lastAppliedSeq: 10,
      recentBalls: [],
      latestCycleNumber: 1,
      latestInningsNumber: 1,
      latestScore: null,
      gapDetected: false,
    };

    // Duplicate (seq <= lastAppliedSeq)
    const dup = applyIncomingBall(state, makeBall(10), 2);
    expect(dup.kind).toBe('duplicate');
    expect(dup.state.lastAppliedSeq).toBe(10);

    // Gap (seq 12 when expecting 11) -> must NOT advance lastAppliedSeq!
    const gap = applyIncomingBall(state, makeBall(12), 2);
    expect(gap.kind).toBe('gap');
    if (gap.kind === 'gap') {
      expect(gap.expectedSeq).toBe(11);
      expect(gap.state.lastAppliedSeq).toBe(10);
      expect(gap.state.gapDetected).toBe(true);
    }

    // Sequential apply + bounded feed size (max 2) + cycle transition
    const a1 = applyIncomingBall(state, makeBall(11, 1, 1), 2);
    expect(a1.kind).toBe('applied');
    state = a1.state;

    const a2 = applyIncomingBall(state, makeBall(12, 1, 2), 2);
    state = a2.state;
    const a3 = applyIncomingBall(state, makeBall(13, 2, 1), 2);
    state = a3.state;

    expect(state.lastAppliedSeq).toBe(13);
    expect(state.latestCycleNumber).toBe(2);
    expect(state.latestInningsNumber).toBe(1);
    expect(state.recentBalls.map((b) => b.seq)).toStrictEqual([13, 12]); // bounded to max 2
  });

  it('flags future cursors for resync and prevents delayed HTTP snapshots from rolling back WS state', () => {
    expect(isFutureCursor(100, 150)).toBe(true);
    expect(isFutureCursor(100, 100)).toBe(false);
    expect(isFutureCursor(101, 100)).toBe(false);

    const current: MatchSummary = {
      id: 'demo',
      title: 'IND vs AUS',
      isSimulated: true,
      status: 'LIVE',
      lastSeq: 125,
      cycleNumber: 2,
      maxOvers: 20,
      teamA: { code: 'IND', name: 'India' },
      teamB: { code: 'AUS', name: 'Australia' },
      currentInnings: {
        inningsNumber: 2,
        battingTeam: 'AUS',
        bowlingTeam: 'IND',
        runs: 12,
        wickets: 0,
        overs: '1.0',
        legalBalls: 6,
        runRate: 12,
        target: null,
        requiredRunRate: null,
        isFreeHit: false,
      },
    };

    // Older cycle HTTP response -> ignored completely (no rollback!)
    const olderCycle: MatchSummary = {
      ...current,
      lastSeq: 120,
      cycleNumber: 1,
      currentInnings: { ...current.currentInnings!, inningsNumber: 2, runs: 99 },
    };
    expect(mergeRefreshedMatchSnapshot(current, olderCycle)).toBe(current);

    // Same cycle/innings slightly older HTTP response -> keeps live score/seq, fills target/RRR
    const sameContextOlder: MatchSummary = {
      ...current,
      lastSeq: 124,
      currentInnings: {
        ...current.currentInnings!,
        runs: 8,
        target: 185,
        requiredRunRate: 9.1,
      },
    };
    const merged = mergeRefreshedMatchSnapshot(current, sameContextOlder);
    expect(merged.lastSeq).toBe(125);
    expect(merged.currentInnings?.runs).toBe(12);
    expect(merged.currentInnings?.target).toBe(185);
    expect(merged.currentInnings?.requiredRunRate).toBe(9.1);
  });
});
