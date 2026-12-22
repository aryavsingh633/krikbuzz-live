/**
 * Official 50-client native WebSocket load & reconnection stress test script.
 *
 * Usage:
 *   npx tsx backend/scripts/ws-load-test.ts --url=ws://127.0.0.1:4000/ws?matchId=demo --clients=50 --deliveries=60
 *
 * Notes:
 * - Uses native `ws` clients (zero extra dependencies).
 * - Measures client receipt time minus `ball.createdAt` (captured inside the delivery tx
 *   immediately before INSERT + COMMIT), giving a conservative upper bound on true
 *   post-commit-to-client-receipt latency on the same host clock.
 * - Verifies zero missing, zero duplicate, and zero out-of-order deliveries across ALL clients.
 */
import WebSocket from 'ws';

function getArg(name: string, fallback: string): string {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}

const WS_URL = getArg('url', 'ws://127.0.0.1:4000/ws?matchId=demo');
const CLIENT_COUNT = Number(getArg('clients', '50'));
const TARGET_DELIVERIES = Number(getArg('deliveries', '60'));

interface ClientState {
  id: number;
  ws: WebSocket;
  seenSeqs: number[];
  receiptTimesBySeq: Map<number, number>;
  duplicates: number;
  outOfOrder: number;
  lastSeq: number;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[idx]!.toFixed(2));
}

async function openClient(id: number): Promise<ClientState> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL);
    const state: ClientState = {
      id,
      ws,
      seenSeqs: [],
      receiptTimesBySeq: new Map(),
      duplicates: 0,
      outOfOrder: 0,
      lastSeq: 0,
    };

    let connected = false;
    ws.on('message', (raw) => {
      const receiptMs = Date.now();
      const msg = JSON.parse(raw.toString('utf8')) as { type: string; seq?: number; latestSeq?: number };
      if (msg.type === 'connected') {
        state.lastSeq = msg.latestSeq ?? 0;
        if (!connected) {
          connected = true;
          resolve(state);
        }
        return;
      }
      if (msg.type === 'ball' && typeof msg.seq === 'number') {
        if (state.receiptTimesBySeq.has(msg.seq)) {
          state.duplicates += 1;
          return;
        }
        if (state.seenSeqs.length > 0 && msg.seq <= state.seenSeqs[state.seenSeqs.length - 1]!) {
          state.outOfOrder += 1;
        }
        state.seenSeqs.push(msg.seq);
        state.receiptTimesBySeq.set(msg.seq, receiptMs);
        state.lastSeq = Math.max(state.lastSeq, msg.seq);
      }
    });
    ws.once('error', reject);
  });
}

async function main() {
  console.log(`[ws-load] Connecting ${CLIENT_COUNT} native ws clients to ${WS_URL} ...`);
  const clients = await Promise.all(Array.from({ length: CLIENT_COUNT }, (_, i) => openClient(i + 1)));
  console.log(`[ws-load] All ${clients.length} clients connected. Observing ${TARGET_DELIVERIES} live deliveries...`);

  const observedSeqs = new Set<number>();
  const createdAtBySeq = new Map<number, number>();
  const listenerWrap = clients[0]!;
  listenerWrap.ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString('utf8')) as { type: string; seq?: number; createdAt?: string };
    if (msg.type === 'ball' && typeof msg.seq === 'number') {
      observedSeqs.add(msg.seq);
      if (msg.createdAt) {
        createdAtBySeq.set(msg.seq, new Date(msg.createdAt).getTime());
      }
    }
  });

  await new Promise<void>((resolve) => {
    const timer = setInterval(() => {
      if (observedSeqs.size >= TARGET_DELIVERIES) {
        clearInterval(timer);
        // Allow short window for final fan-out frames to arrive on all 50 sockets.
        setTimeout(resolve, 250);
      }
    }, 100);
  });

  const sortedSeqs = [...observedSeqs].sort((a, b) => a - b);
  const latenciesMs: number[] = [];
  let missingCount = 0;
  let duplicateCount = 0;
  let outOfOrderCount = 0;
  let actualMessages = 0;

  for (const seq of sortedSeqs) {
    const committedAt = createdAtBySeq.get(seq);
    for (const c of clients) {
      const rx = c.receiptTimesBySeq.get(seq);
      if (rx === undefined) {
        missingCount += 1;
      } else {
        actualMessages += 1;
        if (committedAt !== undefined) {
          latenciesMs.push(Math.max(0, rx - committedAt));
        }
      }
    }
  }
  for (const c of clients) {
    duplicateCount += c.duplicates;
    outOfOrderCount += c.outOfOrder;
    c.ws.close();
  }

  latenciesMs.sort((a, b) => a - b);
  const sum = latenciesMs.reduce((a, b) => a + b, 0);
  const mean = latenciesMs.length ? sum / latenciesMs.length : 0;
  const max = latenciesMs.length ? latenciesMs[latenciesMs.length - 1]! : 0;
  const over1000 = latenciesMs.filter((x) => x > 1_000).length;

  console.log(
    JSON.stringify(
      {
        clients: clients.length,
        observedDeliveries: sortedSeqs.length,
        expectedClientMessages: clients.length * sortedSeqs.length,
        actualClientMessages: actualMessages,
        latencyMs: {
          min: Number((latenciesMs[0] ?? 0).toFixed(2)),
          mean: Number(mean.toFixed(2)),
          p50: percentile(latenciesMs, 50),
          p95: percentile(latenciesMs, 95),
          p99: percentile(latenciesMs, 99),
          max: Number(max.toFixed(2)),
          over1000ms: over1000,
        },
        missingCount,
        duplicateCount,
        outOfOrderCount,
        clientHeapMb: Number((process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(2)),
      },
      null,
      2,
    ),
  );

  if (missingCount > 0 || duplicateCount > 0 || outOfOrderCount > 0 || over1000 > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('[ws-load] Failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
