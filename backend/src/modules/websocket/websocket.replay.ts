import { performance } from 'node:perf_hooks';
import { serializeBallEnvelope, serializeConnectedMessage } from './websocket.serialization.js';
import type {
  PublishedBallEnvelope,
  WsClientRecord,
  WsConfig,
  WsDataAccess,
} from './websocket.types.js';

/**
 * Bounded async semaphore limiting concurrent DB replay queries AND queued waiters so
 * reconnect storms cannot exhaust the PostgreSQL connection pool or leak waiter closures
 * when queued clients disconnect before acquiring a slot.
 */
export class ReplaySemaphore {
  private active = 0;
  private readonly waiters: Array<{
    isCancelled: () => boolean;
    wake: () => void;
    cancel: () => void;
  }> = [];

  constructor(
    private readonly maxConcurrent: number,
    private readonly maxWaiters: number = Math.max(100, maxConcurrent * 10),
  ) {}

  getWaiterCount(): number {
    return this.waiters.length;
  }

  async acquire(isCancelled: () => boolean): Promise<boolean> {
    if (isCancelled()) return false;
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return true;
    }
    this.pruneCancelled();
    if (this.waiters.length >= this.maxWaiters) {
      return false;
    }
    return new Promise<boolean>((resolve) => {
      const waiter = {
        isCancelled,
        wake: () => {
          if (isCancelled()) {
            resolve(false);
            return;
          }
          this.active += 1;
          resolve(true);
        },
        cancel: () => resolve(false),
      };
      this.waiters.push(waiter);
    });
  }

  release(): void {
    this.active = Math.max(0, this.active - 1);
    this.pruneCancelled();
    while (this.waiters.length > 0 && this.active < this.maxConcurrent) {
      const next = this.waiters.shift();
      next?.wake();
    }
  }

  private pruneCancelled(): void {
    for (let i = this.waiters.length - 1; i >= 0; i--) {
      if (this.waiters[i]!.isCancelled()) {
        const [removed] = this.waiters.splice(i, 1);
        // Always resolve pruned waiter promises to false so awaiting callers never hang.
        removed?.cancel();
      }
    }
  }
}

export interface ReplayCallbacks {
  sendFrame(client: WsClientRecord, payload: string, isSlowSensitive: boolean): Promise<boolean>;
  onReplayed(count: number, durationMs: number): void;
  onGapRecovered(count: number): void;
  onDuplicateIgnored(): void;
  closeClient(client: WsClientRecord, code: number, reason: string): void;
}

/**
 * Executes race-free ordered missed-delivery replay and atomic handoff to LIVE state.
 *
 * Precondition: `client` is ALREADY registered in the room with `state = 'REPLAYING'`, so
 * any live publication occurring during watermark capture, DB batching, or buffer draining
 * pushes directly into `client.liveBuffer` instead of bypassing replay order.
 *
 * Transition guarantee: On Node's single-threaded event loop, the final check
 * (`client.liveBuffer.length === 0`) and state flip (`client.state = 'LIVE'`) execute
 * synchronously with NO `await` between them — preventing lost or out-of-order deliveries.
 */
export async function runClientReplay(
  client: WsClientRecord,
  since: bigint,
  dataAccess: WsDataAccess,
  config: WsConfig,
  semaphore: ReplaySemaphore,
  callbacks: ReplayCallbacks,
): Promise<void> {
  const startedAt = performance.now();
  const acquired = await semaphore.acquire(() => client.cancelled);
  if (!acquired || client.cancelled) {
    if (acquired) semaphore.release();
    return;
  }

  let replayedCount = 0;

  try {
    const dbLastSeq = await dataAccess.getMatchLastSeq(client.matchId);
    if (client.cancelled) return;
    if (dbLastSeq === null) {
      callbacks.closeClient(client, 1008, 'Match not found');
      return;
    }

    // Clamp `since` above DB watermark back to DB watermark so we never advance the client
    // cursor past real future deliveries it has not received yet.
    const effectiveSince = since > dbLastSeq ? dbLastSeq : since;
    client.replayCursor = effectiveSince;
    client.lastSentSeq = effectiveSince;

    const connectedSent = await callbacks.sendFrame(
      client,
      serializeConnectedMessage({
        type: 'connected',
        matchId: client.matchId,
        latestSeq: Number(dbLastSeq),
        replayFrom: Number(since),
      }),
      false,
    );
    if (!connectedSent || client.cancelled) return;

    // Step 1: Replay persisted deliveries (effectiveSince, dbLastSeq] in bounded batches
    // WITHOUT holding any PostgreSQL transaction open across slow socket writes.
    const batchOk = await replayRange(
      client,
      dbLastSeq,
      dataAccess,
      config,
      callbacks,
      (n) => {
        replayedCount += n;
      },
    );
    if (!batchOk || client.cancelled) return;

    // Step 2: Drain buffered live events and atomically transition to LIVE.
    while (!client.cancelled) {
      if (client.bufferOverflowed) {
        client.bufferOverflowed = false;
        client.liveBuffer = [];
        const catchupTarget = await dataAccess.getMatchLastSeq(client.matchId);
        if (client.cancelled || catchupTarget === null) return;
        const ok = await replayRange(
          client,
          catchupTarget,
          dataAccess,
          config,
          callbacks,
          (n) => {
            replayedCount += n;
          },
        );
        if (!ok || client.cancelled) return;
        continue;
      }

      // Synchronously snapshot and empty buffer. If empty, flip state to LIVE immediately
      // with zero `await` points between check and transition.
      if (client.liveBuffer.length === 0) {
        client.state = 'LIVE';
        break;
      }

      const buffered: PublishedBallEnvelope[] = client.liveBuffer.sort((a, b) => a.seq - b.seq);
      client.liveBuffer = [];

      for (const envelope of buffered) {
        if (client.cancelled) return;
        const seqBig = BigInt(envelope.seq);

        if (seqBig <= client.lastSentSeq) {
          callbacks.onDuplicateIgnored();
          continue;
        }

        // Gap detected between replay cursor and buffered live event -> recover from DB first!
        if (seqBig > client.lastSentSeq + 1n) {
          const targetBefore = seqBig - 1n;
          const ok = await replayRange(
            client,
            targetBefore,
            dataAccess,
            config,
            callbacks,
            (n) => {
              replayedCount += n;
              callbacks.onGapRecovered(n);
            },
          );
          if (!ok || client.cancelled) return;
          if (client.lastSentSeq + 1n !== seqBig) {
            callbacks.closeClient(client, 1011, 'Unable to recover sequence gap');
            return;
          }
        }

        const sent = await callbacks.sendFrame(client, envelope.payload, true);
        if (!sent || client.cancelled) return;
        client.lastSentSeq = seqBig;
        client.replayCursor = seqBig;
      }
    }

    if (!client.cancelled) {
      callbacks.onReplayed(replayedCount, performance.now() - startedAt);
    }
  } catch (err) {
    console.error(
      `[ws] Replay failed match=${client.matchId} client=${client.id}:`,
      err instanceof Error ? err.message : 'Unknown error',
    );
    if (!client.cancelled) {
      callbacks.closeClient(client, 1011, 'Replay unavailable');
    }
  } finally {
    semaphore.release();
  }
}

async function replayRange(
  client: WsClientRecord,
  upperSeq: bigint,
  dataAccess: WsDataAccess,
  config: WsConfig,
  callbacks: ReplayCallbacks,
  addCount: (n: number) => void,
): Promise<boolean> {
  while (!client.cancelled && client.lastSentSeq < upperSeq) {
    const batch = await dataAccess.fetchBalls(
      client.matchId,
      client.lastSentSeq,
      upperSeq,
      config.replayBatchSize,
    );
    if (client.cancelled) return false;
    if (batch.length === 0) {
      break;
    }

    for (const ball of batch) {
      if (client.cancelled) return false;
      const seqBig = BigInt(ball.seq);
      if (seqBig <= client.lastSentSeq) {
        callbacks.onDuplicateIgnored();
        continue;
      }
      const envelope = serializeBallEnvelope(ball);
      const sent = await callbacks.sendFrame(client, envelope.payload, true);
      if (!sent || client.cancelled) return false;
      client.lastSentSeq = seqBig;
      client.replayCursor = seqBig;
      addCount(1);
    }

    // Yield between batches so replay loops never starve live fan-out or heartbeats.
    if (client.lastSentSeq < upperSeq && !client.cancelled) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  return !client.cancelled;
}
