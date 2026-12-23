import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createApp } from '../app.js';
import { createDatabase, type DatabaseHandle } from '../db/prisma.js';
import type { ChatBroadcastEvent, ChatModerator } from '../modules/chat/index.js';
import { ensureMatchInitialized } from '../modules/simulator/index.js';
import {
  attachWebSocketServer,
  createPrismaWsDataAccess,
  WebSocketHub,
  type WsConfig,
} from '../modules/websocket/index.js';
import { getTestDatabaseUrl } from './test-db.js';

const testEnv = {
  jwtSecret: 'krikbuzz-chat-integration-jwt-secret-key-48bytes-ok',
  jwtExpiresIn: '1h',
  jwtIssuer: 'krikbuzz-live-test',
  jwtAudience: 'krikbuzz-live-api-test',
  bcryptRounds: 4,
  trustProxy: false,
  authRateLimitWindowMs: 60_000,
  authRateLimitMaxIp: 100,
  authRateLimitMaxLoginAccount: 100,
  authMaxConcurrentBcrypt: 20,
};

const wsConfig: WsConfig = {
  heartbeatIntervalMs: 30_000,
  reconcileIntervalMs: 10_000,
  maxConnections: 100,
  maxConcurrentUpgrades: 50,
  maxPayloadBytes: 16_384,
  maxBufferedBytes: 1_048_576,
  replayBatchSize: 500,
  maxReplayBufferEvents: 500,
  maxConcurrentReplays: 20,
  allowedOrigins: [],
  shutdownCloseTimeoutMs: 1_000,
  maxUrlLength: 2_048,
};

function openClient(url: string): Promise<{ ws: WebSocket; events: Array<Record<string, unknown>> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const events: Array<Record<string, unknown>> = [];
    ws.on('message', (data) => {
      events.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
    });
    ws.once('open', () => resolve({ ws, events }));
    ws.once('error', reject);
  });
}

async function waitForEvent(
  events: Array<Record<string, unknown>>,
  predicate: (e: Record<string, unknown>) => boolean,
  timeoutMs = 3_000,
): Promise<Record<string, unknown>> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const found = events.find(predicate);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('Timed out waiting for WebSocket event');
}

describe('Phase 7 chat integration & realtime tests (krikbuzz_test)', () => {
  let db: DatabaseHandle;
  let server: Server;
  let wsHub: WebSocketHub;
  let wsServer: ReturnType<typeof attachWebSocketServer>;
  let baseUrl: string;
  let wsBaseUrl: string;
  let matchId: string;
  const createdUserIds: string[] = [];
  let moderationCalls: string[] = [];
  let moderationBehavior: (text: string) => Promise<{ allowed: boolean; category: 'SAFE' | 'HARASSMENT' }> =
    async () => ({ allowed: true, category: 'SAFE' });
  let dropNextBroadcast = false;

  const moderator: ChatModerator = {
    activeCount: () => 0,
    async moderate(text: string) {
      moderationCalls.push(text);
      return moderationBehavior(text);
    },
  };

  async function signupFan(label: string): Promise<{ token: string; id: string; name: string }> {
    const email = `${label}-${randomUUID()}@krikbuzz.test`;
    const res = await fetch(`${baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'Password123!', name: `Fan ${label}` }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { token: string; user: { id: string; name: string } };
    createdUserIds.push(body.user.id);
    return { token: body.token, id: body.user.id, name: body.user.name };
  }

  beforeAll(async () => {
    db = createDatabase(getTestDatabaseUrl());
    matchId = `chat-${randomUUID().slice(0, 8)}`;
    await ensureMatchInitialized(db.prisma, matchId, { title: 'Chat Test Match' });

    const wsDataAccess = createPrismaWsDataAccess(db.prisma);
    wsHub = new WebSocketHub(wsDataAccess, wsConfig);

    const app = createApp({
      prisma: db.prisma,
      env: testEnv,
      chatModerator: moderator,
      onChatMessageCommitted: (event: ChatBroadcastEvent) => {
        if (dropNextBroadcast) {
          dropNextBroadcast = false;
          throw new Error('Simulated broadcast failure');
        }
        wsHub.broadcastChatMessage(event);
      },
    });
    server = createServer(app);
    wsServer = attachWebSocketServer(server, wsHub, wsDataAccess, wsConfig);

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
    wsBaseUrl = `ws://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await wsServer.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    // Clean up test rows in FK-safe order (ON DELETE RESTRICT).
    await db.prisma.chatMessage.deleteMany({ where: { matchId } });
    await db.prisma.innings.deleteMany({ where: { matchCycle: { matchId } } });
    await db.prisma.match.updateMany({ where: { id: matchId }, data: { currentCycleId: null } });
    await db.prisma.matchCycle.deleteMany({ where: { matchId } });
    await db.prisma.match.deleteMany({ where: { id: matchId } });
    if (createdUserIds.length > 0) {
      await db.prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    await db.disconnect();
  });

  it('enforces auth, validation, 404 before AI call, and returns safe DTO on 201', async () => {
    const fan = await signupFan('dto');
    moderationCalls = [];

    // 401 without token
    const unauth = await fetch(`${baseUrl}/api/matches/${matchId}/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Hello' }),
    });
    expect(unauth.status).toBe(401);

    // 400 on privileged field / empty text
    const bad = await fetch(`${baseUrl}/api/matches/${matchId}/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fan.token}` },
      body: JSON.stringify({ text: 'Hello', role: 'ADMIN' }),
    });
    expect(bad.status).toBe(400);

    // 404 on unknown match — must NOT call OpenRouter moderator
    const notFound = await fetch(`${baseUrl}/api/matches/does-not-exist-xyz/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Hello' }),
    });
    expect(notFound.status).toBe(401);
    const notFoundAuthed = await fetch(`${baseUrl}/api/matches/does-not-exist-xyz/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fan.token}` },
      body: JSON.stringify({ text: 'Hello' }),
    });
    expect(notFoundAuthed.status).toBe(404);
    expect(moderationCalls).toHaveLength(0);

    // 201 approved message with Hindi + Hinglish + emoji
    const ok = await fetch(`${baseUrl}/api/matches/${matchId}/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fan.token}` },
      body: JSON.stringify({ text: '  Kya shot tha विराट! 🔥  ' }),
    });
    expect(ok.status).toBe(201);
    const body = (await ok.json()) as { message: Record<string, unknown> };
    expect(Object.keys(body.message).sort()).toEqual([
      'authorName',
      'createdAt',
      'id',
      'matchId',
      'text',
    ]);
    expect(body.message.authorName).toBe(fan.name);
    expect(body.message.text).toBe('Kya shot tha विराट! 🔥');
    expect(body.message.matchId).toBe(matchId);
  });

  it('rejects abusive (422) and unavailable (503) messages without persisting or broadcasting', async () => {
    const fan = await signupFan('mod');
    const c1 = await openClient(`${wsBaseUrl}/ws?matchId=${matchId}`);
    await waitForEvent(c1.events, (e) => e.type === 'connected');

    const beforeCount = await db.prisma.chatMessage.count({ where: { matchId } });
    const seqBefore = (await db.prisma.match.findUniqueOrThrow({ where: { id: matchId } })).lastSeq;

    try {
      // 422 rejected
      moderationBehavior = async () => ({ allowed: false, category: 'HARASSMENT' });
      const rej = await fetch(`${baseUrl}/api/matches/${matchId}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fan.token}` },
        body: JSON.stringify({ text: 'Abusive sample text' }),
      });
      expect(rej.status).toBe(422);

      // 503 unavailable
      const origMod = moderationBehavior;
      moderationBehavior = async () => {
        const { AppError } = await import('../utils/errors.js');
        throw new AppError(503, 'Unavailable', 'MODERATION_UNAVAILABLE');
      };
      const unavail = await fetch(`${baseUrl}/api/matches/${matchId}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fan.token}` },
        body: JSON.stringify({ text: 'During outage' }),
      });
      expect(unavail.status).toBe(503);
      moderationBehavior = origMod;

      // DB count & ball seq unchanged, no chat WS event emitted
      expect(await db.prisma.chatMessage.count({ where: { matchId } })).toBe(beforeCount);
      expect((await db.prisma.match.findUniqueOrThrow({ where: { id: matchId } })).lastSeq).toBe(
        seqBefore,
      );
      await new Promise((r) => setTimeout(r, 80));
      expect(c1.events.filter((e) => e.type === 'chat')).toHaveLength(0);

      // Next 3 approved messages succeed, 4th hits 429 because the 422 + 503 attempts counted!
      moderationBehavior = async () => ({ allowed: true, category: 'SAFE' });
      const statuses: number[] = [];
      for (let i = 0; i < 4; i += 1) {
        const res = await fetch(`${baseUrl}/api/matches/${matchId}/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fan.token}` },
          body: JSON.stringify({ text: `Cheer ${i}` }),
        });
        statuses.push(res.status);
      }
      expect(statuses).toEqual([201, 201, 201, 429]);
    } finally {
      moderationBehavior = async () => ({ allowed: true, category: 'SAFE' });
      c1.ws.close();
    }
  });

  it('enforces 5/10s rate limit under concurrent POST bursts', async () => {
    const fanA = await signupFan('burstA');
    const fanB = await signupFan('burstB');

    // Slight async delay in moderation verifies reservation happened synchronously before AI await.
    moderationBehavior = async () => {
      await new Promise((r) => setTimeout(r, 40));
      return { allowed: true, category: 'SAFE' };
    };
    try {
      const burstA = await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          fetch(`${baseUrl}/api/matches/${matchId}/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fanA.token}` },
            body: JSON.stringify({ text: `Burst ${i}` }),
          }),
        ),
      );
      const okA = burstA.filter((r) => r.status === 201).length;
      const limitedA = burstA.filter((r) => r.status === 429);
      expect(okA).toBe(5);
      expect(limitedA).toHaveLength(3);
      for (const r of limitedA) {
        expect(Number(r.headers.get('Retry-After'))).toBeGreaterThanOrEqual(1);
      }

      // Separate user is unaffected by fanA's burst limit.
      const resB = await fetch(`${baseUrl}/api/matches/${matchId}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fanB.token}` },
        body: JSON.stringify({ text: 'Fan B gets through!' }),
      });
      expect(resB.status).toBe(201);
    } finally {
      moderationBehavior = async () => ({ allowed: true, category: 'SAFE' });
    }
  });

  it('broadcasts approved messages to multiple WS clients, recovers dropped broadcast, and paginates losslessly', async () => {
    const fan = await signupFan('rt');
    const c1 = await openClient(`${wsBaseUrl}/ws?matchId=${matchId}`);
    const c2 = await openClient(`${wsBaseUrl}/ws?matchId=${matchId}`);
    await Promise.all([
      waitForEvent(c1.events, (e) => e.type === 'connected'),
      waitForEvent(c2.events, (e) => e.type === 'connected'),
    ]);

    const seqBefore = (await db.prisma.match.findUniqueOrThrow({ where: { id: matchId } })).lastSeq;
    try {
      // Anchor chat reconciliation cursor before testing dropped broadcast recovery.
      await wsHub.reconcileChat(matchId);

      // 1. Live broadcast to both clients
      const postRes = await fetch(`${baseUrl}/api/matches/${matchId}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fan.token}` },
        body: JSON.stringify({ text: 'Live broadcast check!' }),
      });
      expect(postRes.status).toBe(201);
      const posted = ((await postRes.json()) as { message: { id: string } }).message;

      const [e1, e2] = await Promise.all([
        waitForEvent(
          c1.events,
          (e) => e.type === 'chat' && (e.message as { id: string }).id === posted.id,
        ),
        waitForEvent(
          c2.events,
          (e) => e.type === 'chat' && (e.message as { id: string }).id === posted.id,
        ),
      ]);
      expect((e1.message as { text: string }).text).toBe('Live broadcast check!');
      expect((e2.message as { text: string }).text).toBe('Live broadcast check!');

      // 2. Dropped post-commit broadcast still returns 201 and is recovered via reconcileChat!
      dropNextBroadcast = true;
      const postDropped = await fetch(`${baseUrl}/api/matches/${matchId}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fan.token}` },
        body: JSON.stringify({ text: 'Recovered via reconcile!' }),
      });
      expect(postDropped.status).toBe(201);
      const droppedId = ((await postDropped.json()) as { message: { id: string } }).message.id;

      const emitted = await wsHub.reconcileChat(matchId);
      expect(emitted).toBeGreaterThanOrEqual(1);
      await waitForEvent(
        c1.events,
        (e) => e.type === 'chat' && (e.message as { id: string }).id === droppedId,
      );

      // Ball sequence completely untouched by chat events.
      expect((await db.prisma.match.findUniqueOrThrow({ where: { id: matchId } })).lastSeq).toBe(
        seqBefore,
      );

      // 3. Cursor pagination (older page with `before`, catch-up with `after`)
      const page1Res = await fetch(`${baseUrl}/api/matches/${matchId}/chat?limit=3`);
      expect(page1Res.status).toBe(200);
      const page1 = (await page1Res.json()) as {
        messages: Array<{ id: string }>;
        hasMore: boolean;
        nextBeforeCursor: string | null;
        latestCursor: string | null;
      };
      expect(page1.messages).toHaveLength(3);
      expect(page1.hasMore).toBe(true);
      expect(page1.nextBeforeCursor).toBeTruthy();

      const page2Res = await fetch(
        `${baseUrl}/api/matches/${matchId}/chat?limit=50&before=${encodeURIComponent(page1.nextBeforeCursor!)}`,
      );
      expect(page2Res.status).toBe(200);
      const page2 = (await page2Res.json()) as { messages: Array<{ id: string }> };
      const page1Ids = new Set(page1.messages.map((m) => m.id));
      for (const m of page2.messages) {
        expect(page1Ids.has(m.id)).toBe(false);
      }

      // Catch-up with `after` returns only strictly newer messages
      const catchUpBefore = page1.latestCursor!;
      const postNewer = await fetch(`${baseUrl}/api/matches/${matchId}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fan.token}` },
        body: JSON.stringify({ text: 'After reconnect!' }),
      });
      expect(postNewer.status).toBe(201);
      const newerId = ((await postNewer.json()) as { message: { id: string } }).message.id;

      const catchUpRes = await fetch(
        `${baseUrl}/api/matches/${matchId}/chat?after=${encodeURIComponent(catchUpBefore)}`,
      );
      expect(catchUpRes.status).toBe(200);
      const catchUp = (await catchUpRes.json()) as { messages: Array<{ id: string }> };
      expect(catchUp.messages.map((m) => m.id)).toEqual([newerId]);
    } finally {
      c1.ws.close();
      c2.ws.close();
    }
  });

  it('recovers A(ok) -> B(dropped) -> C(ok) without duplicates, catches late-committing MVCC rows, and drains >200 msgs', async () => {
    const fan = await signupFan('mvcc');
    const c = await openClient(`${wsBaseUrl}/ws?matchId=${matchId}`);
    await waitForEvent(c.events, (e) => e.type === 'connected');

    try {
      await wsHub.reconcileChat(matchId);

      // Message A: commits & broadcasts normally
      const postA = await fetch(`${baseUrl}/api/matches/${matchId}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fan.token}` },
        body: JSON.stringify({ text: 'Msg A' }),
      });
      const idA = ((await postA.json()) as { message: { id: string } }).message.id;
      await waitForEvent(c.events, (e) => e.type === 'chat' && (e.message as { id: string }).id === idA);

      // Message B: commits, broadcast FAILS
      dropNextBroadcast = true;
      const postB = await fetch(`${baseUrl}/api/matches/${matchId}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fan.token}` },
        body: JSON.stringify({ text: 'Msg B dropped' }),
      });
      const idB = ((await postB.json()) as { message: { id: string } }).message.id;

      // Message C: commits & broadcasts normally (after B!)
      const postC = await fetch(`${baseUrl}/api/matches/${matchId}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fan.token}` },
        body: JSON.stringify({ text: 'Msg C' }),
      });
      const idC = ((await postC.json()) as { message: { id: string } }).message.id;
      await waitForEvent(c.events, (e) => e.type === 'chat' && (e.message as { id: string }).id === idC);

      // Reconcile must recover B without duplicating A or C!
      const emittedABC = await wsHub.reconcileChat(matchId);
      expect(emittedABC).toBe(1);
      await waitForEvent(c.events, (e) => e.type === 'chat' && (e.message as { id: string }).id === idB);

      const chatIdsReceived = c.events
        .filter((e) => e.type === 'chat')
        .map((e) => (e.message as { id: string }).id);
      expect(chatIdsReceived.filter((id) => id === idA)).toHaveLength(1);
      expect(chatIdsReceived.filter((id) => id === idB)).toHaveLength(1);
      expect(chatIdsReceived.filter((id) => id === idC)).toHaveLength(1);

      // Late-committing MVCC row: inserted with timestamp 2 seconds EARLIER than C!
      const lateRow = await db.prisma.$queryRaw<Array<{ id: string }>>`
        INSERT INTO chat_messages (match_id, user_id, text, moderation_status, created_at)
        VALUES (${matchId}, ${fan.id}::uuid, 'Late MVCC row', 'APPROVED', NOW() - INTERVAL '2 seconds')
        RETURNING id
      `;
      const lateId = lateRow[0]!.id;
      const emittedLate = await wsHub.reconcileChat(matchId);
      expect(emittedLate).toBe(1);
      await waitForEvent(c.events, (e) => e.type === 'chat' && (e.message as { id: string }).id === lateId);

      // Burst >200 missed rows (215 rows) in DB and verify multi-batch drain recovers ALL 215 cleanly.
      const bulkInserted = await db.prisma.$queryRaw<Array<{ id: string }>>`
        INSERT INTO chat_messages (match_id, user_id, text, moderation_status, created_at)
        SELECT ${matchId}, ${fan.id}::uuid, 'Bulk #' || g, 'APPROVED', NOW() + (g || ' microseconds')::interval
        FROM generate_series(1, 215) AS g
        RETURNING id
      `;
      const emittedBulk = await wsHub.reconcileChat(matchId);
      expect(emittedBulk).toBe(215);
      const lastBulkId = bulkInserted[bulkInserted.length - 1]!.id;
      await waitForEvent(
        c.events,
        (e) => e.type === 'chat' && (e.message as { id: string }).id === lastBulkId,
      );
    } finally {
      c.ws.close();
    }
  }, 15_000);
});
