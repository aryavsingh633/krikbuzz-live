import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  applyHomeBallToMatchSummary,
  applyHomeBallToRecentFeed,
  applyHomeCommentaryToFeed,
} from '../hooks/useHomeMatchesStream';
import type { BallEvent, MatchSummary } from '../types/realtime';

const SRC_DIR = path.resolve(__dirname, '..');

function makeMatch(overrides: Partial<MatchSummary> = {}): MatchSummary {
  return {
    id: 'demo',
    title: 'IND vs AUS — Simulated T20',
    isSimulated: true,
    simEnabled: true,
    status: 'LIVE',
    lastSeq: 10,
    cycleNumber: 5,
    maxOvers: 20,
    resultSummary: null,
    teamA: { code: 'IND', name: 'India (Simulated)' },
    teamB: { code: 'AUS', name: 'Australia (Simulated)' },
    currentInnings: {
      inningsNumber: 1,
      battingTeam: 'IND',
      bowlingTeam: 'AUS',
      runs: 18,
      wickets: 0,
      overs: '1.4',
      legalBalls: 10,
      remainingLegalBalls: 110,
      runRate: 10.8,
      target: null,
      runsRequired: null,
      requiredRunRate: null,
      isFreeHit: false,
    },
    ...overrides,
  };
}

function makeBall(overrides: Partial<BallEvent> = {}): BallEvent {
  return {
    type: 'ball',
    seq: 11,
    matchId: 'demo',
    cycleNumber: 5,
    innings: 1,
    over: 2,
    ballInOver: 5,
    deliveryIndexInOver: 5,
    isLegal: true,
    battingRuns: 4,
    extraType: 'NONE',
    extraRuns: 0,
    wideRuns: 0,
    noBallRuns: 0,
    byeRuns: 0,
    legByeRuns: 0,
    totalRuns: 4,
    eventCode: '4',
    isBoundary: true,
    completedRuns: 4,
    isWicket: false,
    wicketType: null,
    dismissedPlayer: null,
    batter: 'V. Kohli',
    nonStriker: 'R. Sharma',
    bowler: 'M. Starc',
    score: { runs: 22, wickets: 0, overs: '1.5', legalBalls: 11, runRate: 12 },
    description: 'Four through the covers.',
    commentary: null,
    createdAt: '2026-12-27T01:46:00.000Z',
    ...overrides,
  };
}

describe('Homepage real-time match stream reducers & lifecycle guards', () => {
  it('updates runs, wickets, overs, and run rate in place without flagging transition mid-over', () => {
    const prev = makeMatch();
    const { next, meta } = applyHomeBallToMatchSummary(prev, makeBall());

    expect(next.lastSeq).toBe(11);
    expect(next.currentInnings?.runs).toBe(22);
    expect(next.currentInnings?.overs).toBe('1.5');
    expect(next.currentInnings?.remainingLegalBalls).toBe(109);
    expect(next.currentInnings?.runRate).toBe(12);
    expect(meta.transitioned).toBe(false);
    expect(meta.overCompleted).toBe(false);
    expect(meta.looksMatchTerminal).toBe(false);
  });

  it('detects over completion, wickets, innings transitions, terminal chases, and cycle restarts independently', () => {
    const inn1 = makeMatch();
    const overEndBall = makeBall({ seq: 12, ballInOver: 6, isWicket: true, score: { runs: 22, wickets: 1, overs: '2.0', legalBalls: 12, runRate: 11 } });
    const afterOver = applyHomeBallToMatchSummary(inn1, overEndBall);
    expect(afterOver.meta.overCompleted).toBe(true);
    expect(afterOver.meta.isWicket).toBe(true);

    // Innings 1 -> Innings 2 transition
    const inn2Start = applyHomeBallToMatchSummary(
      inn1,
      makeBall({ seq: 121, innings: 2, over: 1, ballInOver: 1, score: { runs: 1, wickets: 0, overs: '0.1', legalBalls: 1, runRate: 6 } }),
    );
    expect(inn2Start.meta.transitioned).toBe(true);
    expect(inn2Start.meta.inningsChanged).toBe(true);
    expect(inn2Start.next.currentInnings?.target).toBeNull();

    // Terminal ball of innings 2 (target chased)
    const demo2Chasing = makeMatch({
      id: 'demo-2',
      teamA: { code: 'ENG', name: 'England (Simulated)' },
      teamB: { code: 'SA', name: 'South Africa (Simulated)' },
      currentInnings: {
        ...makeMatch().currentInnings!,
        inningsNumber: 2,
        battingTeam: 'SA',
        bowlingTeam: 'ENG',
        runs: 170,
        wickets: 5,
        overs: '19.3',
        legalBalls: 117,
        remainingLegalBalls: 3,
        target: 174,
        runsRequired: 4,
      },
    });
    const chaseComplete = applyHomeBallToMatchSummary(
      demo2Chasing,
      makeBall({ seq: 240, innings: 2, over: 20, ballInOver: 4, battingRuns: 4, totalRuns: 4, score: { runs: 174, wickets: 5, overs: '19.4', legalBalls: 118, runRate: 8.85 } }),
    );
    expect(chaseComplete.meta.looksMatchTerminal).toBe(true);
    expect(chaseComplete.next.currentInnings?.runsRequired).toBe(0);

    // Admin restart of completed demo-2 into Cycle 6 flips status back to LIVE and clears old resultSummary
    const completedDemo2 = makeMatch({
      id: 'demo-2',
      status: 'COMPLETED',
      simEnabled: false,
      cycleNumber: 5,
      resultSummary: 'SA won by 5 wickets',
      lastSeq: 240,
    });
    const restarted = applyHomeBallToMatchSummary(
      completedDemo2,
      makeBall({ seq: 241, cycleNumber: 6, innings: 1, over: 1, ballInOver: 1, score: { runs: 0, wickets: 0, overs: '0.1', legalBalls: 1, runRate: 0 } }),
    );
    expect(restarted.meta.cycleChanged).toBe(true);
    expect(restarted.next.status).toBe('LIVE');
    expect(restarted.next.resultSummary).toBeNull();
    expect(restarted.next.cycleNumber).toBe(6);
  });

  it('deduplicates feed deliveries, sorts newest first, and attaches live commentary without reordering', () => {
    const b10 = makeBall({ seq: 10, commentary: null });
    const b11 = makeBall({ seq: 11, commentary: null });
    const feed1 = applyHomeBallToRecentFeed([b10], b11, 8);
    expect(feed1.map((b) => b.seq)).toEqual([11, 10]);

    // Duplicate delivery is ignored
    const feedDup = applyHomeBallToRecentFeed(feed1, b11, 8);
    expect(feedDup.map((b) => b.seq)).toEqual([11, 10]);

    // Live commentary attaches strictly by ballSeq
    const withComm = applyHomeCommentaryToFeed(feed1, {
      type: 'commentary',
      matchId: 'demo',
      ballSeq: 11,
      text: 'Cracked through extra cover for four!',
    });
    expect(withComm[0]?.commentary).toBe('Cracked through extra cover for four!');
    expect(withComm[1]?.commentary).toBeNull();
  });

  it('enforces single WS per match, StrictMode cleanup, no polling intervals, and zero AI triggers', () => {
    const hookSrc = readFileSync(path.join(SRC_DIR, 'hooks/useHomeMatchesStream.ts'), 'utf8');
    const homeSrc = readFileSync(path.join(SRC_DIR, 'pages/HomePage.tsx'), 'utf8');

    expect(hookSrc).toContain('buildMatchWebSocketUrl');
    expect(hookSrc).toContain('mergeRefreshedMatchSnapshot');
    expect(hookSrc).toContain('inFlightRefreshRef.current = null');
    expect(hookSrc).toContain('closeAllSockets');
    expect(hookSrc).toContain('genByIdRef');
    expect(hookSrc).not.toContain('setInterval');
    expect(hookSrc).not.toContain('askMatchRequest');

    expect(homeSrc).toContain('useHomeMatchesStream');
    expect(homeSrc).not.toContain('setInterval');
    expect(homeSrc).not.toContain('askMatchRequest');
    expect(homeSrc).toContain('applyHomeBallToRecentFeed');
    expect(homeSrc).toContain('applyHomeCommentaryToFeed');
  });
});
