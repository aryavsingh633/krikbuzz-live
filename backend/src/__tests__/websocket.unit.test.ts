import type { IncomingMessage } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import type { BallDto } from '../modules/matches/matches.types.js';
import {
  MatchPublicationCoordinator,
  ReplaySemaphore,
  runClientReplay,
  serializeBallEnvelope,
  validateUpgradeRequest,
  type WsClientRecord,
  type WsConfig,
  type WsDataAccess,
} from '../modules/websocket/index.js';

function makeReq(url: string, headers: Record<string, string | undefined> = {}): IncomingMessage {
  return { url, headers } as IncomingMessage;
}

function makeBall(seq: number, matchId = 'demo'): BallDto {
  return {
    type: 'ball',
    seq,
    matchId,
    cycleNumber: 1,
    innings: 1,
    over: Math.floor((seq - 1) / 6) + 1,
    ballInOver: ((seq - 1) % 6) + 1,
    deliveryIndexInOver: ((seq - 1) % 6) + 1,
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
    description: `0.${((seq - 1) % 6) + 1} M. Starc to R. Sharma, 1 run`,
    commentary: null,
    score: {
      runs: seq,
      wickets: 0,
      overs: `${Math.floor(seq / 6)}.${seq % 6}`,
      legalBalls: seq,
      runRate: 6,
    },
    createdAt: '2026-12-22T12:00:00.000Z',
  };
}

const TEST_CONFIG: WsConfig = {
  heartbeatIntervalMs: 30_000,
  reconcileIntervalMs: 1_000,
  maxConnections: 100,
  maxConcurrentUpgrades: 50,
  maxPayloadBytes: 16_384,
  maxBufferedBytes: 1_048_576,
  replayBatchSize: 2,
  maxReplayBufferEvents: 5,
  maxConcurrentReplays: 4,
  allowedOrigins: ['http://localhost:5173'],
  shutdownCloseTimeoutMs: 1_000,
  maxUrlLength: 512,
};

describe('WebSocket unit tests (validation, serialization, ordering, replay races)', () => {
  it('validates upgrade paths, query params, duplicate keys, safe integers, and origins', () => {
    const opts = { allowedOrigins: ['http://localhost:5173'], maxUrlLength: 200 };

    // Valid native evaluator client (no Origin header)
    expect(validateUpgradeRequest(makeReq('/ws?matchId=demo&since=104'), opts)).toEqual({
      ok: true,
      params: { matchId: 'demo', since: 104n },
    });

    // Valid live-only subscription (since omitted)
    expect(validateUpgradeRequest(makeReq('/ws?matchId=demo'), opts)).toEqual({
      ok: true,
      params: { matchId: 'demo', since: null },
    });

    // Allowed explicit browser origin & exact same-origin Host match
    expect(
      validateUpgradeRequest(makeReq('/ws?matchId=demo', { origin: 'http://localhost:5173' }), opts)
        .ok,
    ).toBe(true);
    expect(
      validateUpgradeRequest(
        makeReq('/ws?matchId=demo', {
          origin: 'https://krikbuzz.example.com',
          host: 'krikbuzz.example.com',
        }),
        opts,
      ).ok,
    ).toBe(true);

    // Rejected origin (CSWSH defense)
    expect(
      validateUpgradeRequest(
        makeReq('/ws?matchId=demo', { origin: 'https://evil.example.com', host: 'krikbuzz.example.com' }),
        opts,
      ),
    ).toMatchObject({ ok: false, statusCode: 403 });

    // Invalid paths, missing matchId, duplicate params, unsafe/negative/fractional since, oversized URL
    expect(validateUpgradeRequest(makeReq('/socket.io/?matchId=demo'), opts)).toMatchObject({
      ok: false,
      statusCode: 404,
    });
    expect(validateUpgradeRequest(makeReq('/ws'), opts)).toMatchObject({ ok: false, statusCode: 400 });
    expect(
      validateUpgradeRequest(makeReq('/ws?matchId=demo&matchId=other'), opts),
    ).toMatchObject({ ok: false, statusCode: 400 });
    expect(
      validateUpgradeRequest(makeReq('/ws?matchId=demo&since=1&since=2'), opts),
    ).toMatchObject({ ok: false, statusCode: 400 });
    expect(validateUpgradeRequest(makeReq('/ws?matchId=demo&since=-1'), opts)).toMatchObject({
      ok: false,
      statusCode: 400,
    });
    expect(validateUpgradeRequest(makeReq('/ws?matchId=demo&since=1.5'), opts)).toMatchObject({
      ok: false,
      statusCode: 400,
    });
    expect(validateUpgradeRequest(makeReq('/ws?matchId=demo&since=abc'), opts)).toMatchObject({
      ok: false,
      statusCode: 400,
    });
    expect(
      validateUpgradeRequest(
        makeReq(`/ws?matchId=demo&since=${BigInt(Number.MAX_SAFE_INTEGER) + 1n}`),
        opts,
      ),
    ).toMatchObject({ ok: false, statusCode: 400 });
    expect(validateUpgradeRequest(makeReq('/ws?matchId=demo&foo=bar'), opts)).toMatchObject({
      ok: false,
      statusCode: 400,
    });
    expect(
      validateUpgradeRequest(makeReq(`/ws?matchId=${'a'.repeat(210)}`), opts),
    ).toMatchObject({ ok: false, statusCode: 400 });
  });

  it('serializes canonical ball envelopes and rejects unsafe seq values', () => {
    const env = serializeBallEnvelope(makeBall(105));
    const parsed = JSON.parse(env.payload) as { type: string; seq: number };
    expect(parsed.type).toBe('ball');
    expect(parsed.seq).toBe(105);
    expect(() => serializeBallEnvelope(makeBall(0))).toThrow();
    expect(() => serializeBallEnvelope(makeBall(Number.MAX_SAFE_INTEGER + 1))).toThrow();
  });

  it('orders out-of-order, duplicate, and reconciled events strictly by sequence', async () => {
    const store = new Map<number, BallDto>([
      [1, makeBall(1)],
      [2, makeBall(2)],
      [3, makeBall(3)],
      [4, makeBall(4)],
    ]);
    let dbLastSeq = 4n;
    const emitted: number[] = [];
    let duplicates = 0;
    let gaps = 0;
    let reconcileErrors = 0;

    const dataAccess: WsDataAccess = {
      async getMatchLastSeq() {
        return dbLastSeq;
      },
      async fetchBalls(_m, gtSeq, lteSeq, limit) {
        return [...store.values()]
          .filter((b) => BigInt(b.seq) > gtSeq && BigInt(b.seq) <= lteSeq)
          .sort((a, b) => a.seq - b.seq)
          .slice(0, limit);
      },
    };

    const coordinator = new MatchPublicationCoordinator('demo', 0n, dataAccess, 2, {
      onBroadcast: (_id, env) => emitted.push(env.seq),
      onDuplicateIgnored: () => {
        duplicates += 1;
      },
      onGapRecovered: (n) => {
        gaps += n;
      },
      onReconcileRun: () => undefined,
      onReconcileError: () => {
        reconcileErrors += 1;
      },
    });

    // Out-of-order arrival: notify seq 3 BEFORE 1 & 2 -> recovers [1, 2, 3] in order!
    await coordinator.notifyCommitted(3n);
    expect(emitted).toStrictEqual([1, 2, 3]);
    expect(gaps).toBe(2);

    // Duplicate notification for seq 2 -> ignored!
    await coordinator.notifyCommitted(2n);
    expect(duplicates).toBe(1);
    expect(emitted).toStrictEqual([1, 2, 3]);

    // Missed notification for seq 4 -> reconciliation recovers it!
    await Promise.all([coordinator.reconcile(), coordinator.reconcile()]);
    expect(emitted).toStrictEqual([1, 2, 3, 4]);
    expect(coordinator.getLastBroadcastSeq()).toBe(4n);

    // Temporary DB failure during reconcile does not throw or advance cursor.
    dbLastSeq = 5n;
    store.set(5, makeBall(5));
    const failingAccess = vi.spyOn(dataAccess, 'getMatchLastSeq').mockRejectedValueOnce(new Error('db blip'));
    await coordinator.reconcile();
    expect(reconcileErrors).toBe(1);
    expect(coordinator.getLastBroadcastSeq()).toBe(4n);
    failingAccess.mockRestore();

    await coordinator.reconcile();
    expect(emitted).toStrictEqual([1, 2, 3, 4, 5]);
  });

  it('handles replay-to-live transitions when deliveries commit during watermark, batching, and buffer drain', async () => {
    const store = new Map<number, BallDto>();
    for (let i = 1; i <= 5; i++) store.set(i, makeBall(i));
    let dbLastSeq = 5n;
    const sent: Array<{ type: string; seq?: number }> = [];
    let fetchCalls = 0;

    const client: WsClientRecord = {
      id: 'c1',
      matchId: 'demo',
      ws: {} as WsClientRecord['ws'],
      state: 'REPLAYING',
      lastSentSeq: 2n,
      replayCursor: 2n,
      liveBuffer: [],
      isAlive: true,
      cancelled: false,
      drainingBackpressure: false,
      bufferOverflowed: false,
    };

    const dataAccess: WsDataAccess = {
      async getMatchLastSeq() {
        // Inject seq 6 right during watermark capture!
        store.set(6, makeBall(6));
        dbLastSeq = 6n;
        client.liveBuffer.push(serializeBallEnvelope(makeBall(6)));
        return 5n; // Watermark saw 5 while 6 buffered live
      },
      async fetchBalls(_m, gtSeq, lteSeq, limit) {
        fetchCalls += 1;
        if (fetchCalls === 1) {
          // Inject duplicate seq 5 + live seq 7 during DB batch retrieval!
          store.set(7, makeBall(7));
          dbLastSeq = 7n;
          client.liveBuffer.push(serializeBallEnvelope(makeBall(5)));
          client.liveBuffer.push(serializeBallEnvelope(makeBall(7)));
        }
        return [...store.values()]
          .filter((b) => BigInt(b.seq) > gtSeq && BigInt(b.seq) <= lteSeq)
          .sort((a, b) => a.seq - b.seq)
          .slice(0, limit);
      },
    };

    await runClientReplay(client, 2n, dataAccess, TEST_CONFIG, new ReplaySemaphore(2), {
      sendFrame: async (_c, payload) => {
        const parsed = JSON.parse(payload) as { type: string; seq?: number };
        sent.push(parsed);
        // Inject seq 8 right as seq 7 is draining before LIVE flip!
        if (parsed.seq === 7 && dbLastSeq < 8n) {
          store.set(8, makeBall(8));
          dbLastSeq = 8n;
          client.liveBuffer.push(serializeBallEnvelope(makeBall(8)));
        }
        return true;
      },
      onReplayed: () => undefined,
      onGapRecovered: () => undefined,
      onDuplicateIgnored: () => undefined,
      closeClient: () => undefined,
    });

    expect(client.state).toBe('LIVE');
    expect(client.lastSentSeq).toBe(8n);
    const ballSeqs = sent.filter((m) => m.type === 'ball').map((m) => m.seq);
    expect(ballSeqs).toStrictEqual([3, 4, 5, 6, 7, 8]);
  });

  it('recovers from liveBuffer overflow and clamps since > lastSeq without skipping future balls', async () => {
    const store = new Map<number, BallDto>([
      [1, makeBall(1)],
      [2, makeBall(2)],
      [3, makeBall(3)],
    ]);
    const sent: number[] = [];
    const client: WsClientRecord = {
      id: 'c2',
      matchId: 'demo',
      ws: {} as WsClientRecord['ws'],
      state: 'REPLAYING',
      lastSentSeq: 99n,
      replayCursor: 99n,
      liveBuffer: [],
      isAlive: true,
      cancelled: false,
      drainingBackpressure: false,
      bufferOverflowed: true, // Simulate overflow during replay!
    };

    const dataAccess: WsDataAccess = {
      async getMatchLastSeq() {
        return 3n;
      },
      async fetchBalls(_m, gtSeq, lteSeq, limit) {
        return [...store.values()]
          .filter((b) => BigInt(b.seq) > gtSeq && BigInt(b.seq) <= lteSeq)
          .sort((a, b) => a.seq - b.seq)
          .slice(0, limit);
      },
    };

    await runClientReplay(client, 99n, dataAccess, TEST_CONFIG, new ReplaySemaphore(2), {
      sendFrame: async (_c, payload) => {
        const parsed = JSON.parse(payload) as { type: string; seq?: number };
        if (parsed.type === 'ball' && parsed.seq) sent.push(parsed.seq);
        return true;
      },
      onReplayed: () => undefined,
      onGapRecovered: () => undefined,
      onDuplicateIgnored: () => undefined,
      closeClient: () => undefined,
    });

    expect(sent).toStrictEqual([]);
    expect(client.state).toBe('LIVE');
    // Clamped back to dbLastSeq=3 so seq 4+ will still be delivered!
    expect(client.lastSentSeq).toBe(3n);
  });
});
