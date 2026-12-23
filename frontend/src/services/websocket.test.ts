import { describe, expect, it } from 'vitest';
import {
  applyCommentaryEvent,
  applyIncomingBall,
  buildMatchWebSocketUrl,
  computeReconnectDelayMs,
  computeSnapshotRetryPlan,
  createCoalescedLoader,
  isFutureCursor,
  mergeChatMessages,
  mergeRefreshedMatchSnapshot,
  parseServerStreamEvent,
  shouldRefreshPredictionsForBall,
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

  it('triggers prediction refreshes on over starts (incl. WIDE/NO_BALL), over ends, innings & cycle changes without polling mid-over', () => {
    let key: string | null = null;
    const step = (ball: {
      cycleNumber: number;
      innings: number;
      over: number;
      deliveryIndexInOver: number;
      isLegal: boolean;
      ballInOver: number;
    }) => {
      const res = shouldRefreshPredictionsForBall(key, ball);
      key = res.nextKey;
      return res.shouldRefresh;
    };

    // Over 1 ball 1 -> REFRESH (locks Over 1, opens Over 2)
    expect(step({ cycleNumber: 1, innings: 1, over: 1, deliveryIndexInOver: 1, isLegal: true, ballInOver: 1 })).toBe(true);
    // Mid-over balls 2..5 (incl. mid-over wide) -> NO redundant refresh!
    expect(step({ cycleNumber: 1, innings: 1, over: 1, deliveryIndexInOver: 2, isLegal: true, ballInOver: 2 })).toBe(false);
    expect(step({ cycleNumber: 1, innings: 1, over: 1, deliveryIndexInOver: 3, isLegal: false, ballInOver: 2 })).toBe(false);
    expect(step({ cycleNumber: 1, innings: 1, over: 1, deliveryIndexInOver: 4, isLegal: true, ballInOver: 3 })).toBe(false);
    expect(step({ cycleNumber: 1, innings: 1, over: 1, deliveryIndexInOver: 5, isLegal: true, ballInOver: 4 })).toBe(false);
    expect(step({ cycleNumber: 1, innings: 1, over: 1, deliveryIndexInOver: 6, isLegal: true, ballInOver: 5 })).toBe(false);
    // Over 1 6th legal ball -> REFRESH (over settles)
    expect(step({ cycleNumber: 1, innings: 1, over: 1, deliveryIndexInOver: 7, isLegal: true, ballInOver: 6 })).toBe(true);

    // Over 2 starts with a WIDE (isLegal: false, ballInOver: 0!) -> REFRESH (locks Over 2, opens Over 3!)
    expect(step({ cycleNumber: 1, innings: 1, over: 2, deliveryIndexInOver: 1, isLegal: false, ballInOver: 0 })).toBe(true);
    // Next legal ball 1 of Over 2 -> NO redundant refresh
    expect(step({ cycleNumber: 1, innings: 1, over: 2, deliveryIndexInOver: 2, isLegal: true, ballInOver: 1 })).toBe(false);

    // Over 3 starts with a NO_BALL (isLegal: false, ballInOver: 0!) -> REFRESH (locks Over 3, opens Over 4!)
    expect(step({ cycleNumber: 1, innings: 1, over: 3, deliveryIndexInOver: 1, isLegal: false, ballInOver: 0 })).toBe(true);

    // Innings transition -> REFRESH
    expect(step({ cycleNumber: 1, innings: 2, over: 1, deliveryIndexInOver: 1, isLegal: true, ballInOver: 1 })).toBe(true);

    // Match cycle transition -> REFRESH
    expect(step({ cycleNumber: 2, innings: 1, over: 1, deliveryIndexInOver: 1, isLegal: true, ballInOver: 1 })).toBe(true);
  });

  it('bounds snapshot retries with exponential backoff and coalesces concurrent fetches', async () => {
    // Backoff schedule (no random jitter): 1s -> 2s -> 4s -> 8s -> 10s cap
    expect(computeSnapshotRetryPlan(0, () => 0.5)).toBe(1_000);
    expect(computeSnapshotRetryPlan(1, () => 0.5)).toBe(2_000);
    expect(computeSnapshotRetryPlan(2, () => 0.5)).toBe(4_000);
    expect(computeSnapshotRetryPlan(3, () => 0.5)).toBe(8_000);
    expect(computeSnapshotRetryPlan(10, () => 1)).toBe(10_000);

    // Over 10 seconds of backend outage, bounded backoff yields ONLY 4 retry attempts (vs 174 in 3s!).
    let elapsed = 0;
    let attempts = 0;
    while (elapsed < 10_000) {
      elapsed += computeSnapshotRetryPlan(attempts, () => 0.5);
      attempts += 1;
    }
    expect(attempts).toBeLessThanOrEqual(5);

    // Coalescing ensures concurrent refresh calls trigger exactly ONE network fetch.
    let fetchCalls = 0;
    const load = createCoalescedLoader(async () => {
      fetchCalls += 1;
      await new Promise((r) => setTimeout(r, 20));
      return 'snapshot';
    });
    const results = await Promise.all([load(), load(), load()]);
    expect(results).toStrictEqual(['snapshot', 'snapshot', 'snapshot']);
    expect(fetchCalls).toBe(1);
    // Subsequent call after completion runs a fresh fetch.
    await load();
    expect(fetchCalls).toBe(2);
  });

  it('invokes receiver-sensitive browser fetch safely without Illegal invocation', async () => {
    // Reproduces Chrome WebIDL check: calling native window.fetch as `ref.current(...)`
    // passes the ref object as `this` and throws "Illegal invocation".
    const strictReceiver = {
      fetch(this: unknown, input: RequestInfo | URL, _init?: RequestInit) {
        if (this !== strictReceiver && this !== undefined) {
          throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
        }
        return Promise.resolve(
          new Response(JSON.stringify({ ok: true, url: String(input), hasInit: Boolean(_init) })),
        );
      },
    };

    const refLike = { current: strictReceiver.fetch };
    // Faulty pattern throws:
    expect(() => refLike.current('/api/matches')).toThrow(/Illegal invocation/);

    // Corrected local-variable / wrapper pattern succeeds:
    const safeFetch: typeof fetch = (input, init) => strictReceiver.fetch(input, init);
    const wrappedRef = { current: safeFetch };
    const res = await wrappedRef.current('/api/matches');
    expect(res.ok).toBe(true);

    const runFetch = refLike.current;
    const res2 = await runFetch('/api/matches');
    expect(res2.ok).toBe(true);
  });

  it('parses chat WS frames strictly and merges/deduplicates history + live messages deterministically', () => {
    const valid = parseServerStreamEvent(
      JSON.stringify({
        type: 'chat',
        matchId: 'demo',
        message: {
          id: 'm2',
          authorName: 'Aarav',
          text: 'What a yorker! 🔥',
          createdAt: '2026-12-22T19:00:02.000Z',
        },
      }),
    );
    expect(valid?.type).toBe('chat');
    expect(
      parseServerStreamEvent(
        JSON.stringify({ type: 'chat', matchId: 'demo', message: { id: '', text: 'bad' } }),
      ),
    ).toBeNull();

    // Live message arrives before history completes: mergeChatMessages keeps both sorted & deduped.
    const live = [
      {
        id: 'm2',
        matchId: 'demo',
        authorName: 'Aarav',
        text: 'Second',
        createdAt: '2026-12-22T19:00:02.000Z',
      },
    ];
    const history = [
      {
        id: 'm1',
        matchId: 'demo',
        authorName: 'Riya',
        text: 'First',
        createdAt: '2026-12-22T19:00:01.000Z',
      },
      {
        id: 'm2',
        matchId: 'demo',
        authorName: 'Aarav',
        text: 'Second',
        createdAt: '2026-12-22T19:00:02.000Z',
      },
    ];
    const merged = mergeChatMessages(live, history, 200);
    expect(merged.map((m) => m.id)).toEqual(['m1', 'm2']);

    // Cap keeps newest messages when feed exceeds maxItems.
    const capped = mergeChatMessages(
      merged,
      [
        {
          id: 'm3',
          matchId: 'demo',
          authorName: 'Sam',
          text: 'Third',
          createdAt: '2026-12-22T19:00:03.000Z',
        },
      ],
      2,
    );
    expect(capped.map((m) => m.id)).toEqual(['m2', 'm3']);

    // Preserves microsecond-exact ordering when two messages share the exact same millisecond.
    const sameMs = mergeChatMessages(
      [
        {
          id: 'z-earlier-micros',
          matchId: 'demo',
          authorName: 'A',
          text: 'First µs',
          createdAt: '2026-12-22T19:00:05.123100Z',
        },
      ],
      [
        {
          id: 'a-later-micros',
          matchId: 'demo',
          authorName: 'B',
          text: 'Second µs',
          createdAt: '2026-12-22T19:00:05.123900Z',
        },
      ],
      200,
    );
    expect(sameMs.map((m) => m.id)).toEqual(['z-earlier-micros', 'a-later-micros']);
  });

  it('parses commentary WS events and attaches early/late/duplicate commentary safely', () => {
    const valid = parseServerStreamEvent(
      JSON.stringify({ type: 'commentary', matchId: 'demo', ballSeq: 7, text: 'Four runs for IND.' }),
    );
    expect(valid?.type).toBe('commentary');
    expect(
      parseServerStreamEvent(JSON.stringify({ type: 'commentary', matchId: 'demo', ballSeq: 0, text: 'bad' })),
    ).toBeNull();

    // Early arrival before ball 7 exists in recentBalls -> cached cleanly!
    const early = applyCommentaryEvent([], new Map(), 7, 'Four runs for IND.');
    expect(early.changed).toBe(true);
    expect(early.commentaryBySeq.get(7)).toBe('Four runs for IND.');

    // Duplicate text ignored cleanly.
    const dup = applyCommentaryEvent([], early.commentaryBySeq, 7, 'Four runs for IND.');
    expect(dup.changed).toBe(false);

    // Attaches to existing ball without altering seq or order.
    const balls = [
      {
        type: 'ball' as const,
        seq: 8,
        matchId: 'demo',
        cycleNumber: 1,
        innings: 1,
        over: 2,
        ballInOver: 2,
        deliveryIndexInOver: 2,
        isLegal: true,
        battingRuns: 1,
        extraType: 'NONE' as const,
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
        description: '1 run',
        commentary: null,
        score: { runs: 10, wickets: 0, overs: '1.2', legalBalls: 8, runRate: 7.5 },
        createdAt: '2026-12-23T00:00:00Z',
      },
      {
        type: 'ball' as const,
        seq: 7,
        matchId: 'demo',
        cycleNumber: 1,
        innings: 1,
        over: 2,
        ballInOver: 1,
        deliveryIndexInOver: 1,
        isLegal: true,
        battingRuns: 4,
        extraType: 'NONE' as const,
        extraRuns: 0,
        wideRuns: 0,
        noBallRuns: 0,
        byeRuns: 0,
        legByeRuns: 0,
        totalRuns: 4,
        isBoundary: true,
        completedRuns: 0,
        isWicket: false,
        wicketType: null,
        batter: 'A',
        nonStriker: 'B',
        bowler: 'C',
        dismissedPlayer: null,
        eventCode: '4',
        description: 'Four',
        commentary: null,
        score: { runs: 9, wickets: 0, overs: '1.1', legalBalls: 7, runRate: 7.71 },
        createdAt: '2026-12-23T00:00:00Z',
      },
    ];
    const attached = applyCommentaryEvent(balls, new Map(), 7, 'Grounded line for 7.');
    expect(attached.recentBalls.map((b) => b.seq)).toEqual([8, 7]);
    expect(attached.recentBalls[1]!.commentary).toBe('Grounded line for 7.');
    expect(attached.recentBalls[0]!.commentary).toBeNull();
  });
});
