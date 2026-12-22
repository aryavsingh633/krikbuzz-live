import { performance } from 'node:perf_hooks';
import { serializeBallEnvelope } from './websocket.serialization.js';
import type { PublishedBallEnvelope, WsDataAccess } from './websocket.types.js';

export interface PublicationCallbacks {
  onBroadcast(matchId: string, envelope: PublishedBallEnvelope, durationMs: number): void;
  onDuplicateIgnored(): void;
  onGapRecovered(count: number): void;
  onReconcileRun(recoveredCount: number): void;
  onReconcileError(): void;
}

/**
 * Per-match ordered publication coordinator.
 *
 * Uses O(1) memory coalescing (`pendingTargetSeq` + single active drain loop) instead of
 * chaining unbounded promises — so even thousands of notifications during a PostgreSQL
 * outage collapse into a single recovery sweep without memory growth.
 *
 * All immediate notifications AND periodic PostgreSQL reconciliation sweeps serialize through
 * this coordinator, maintaining one authoritative `lastBroadcastSeq` cursor:
 * - seq <= lastBroadcastSeq       -> duplicate, ignored.
 * - seq === lastBroadcastSeq + 1  -> fetch canonical DTO, broadcast, advance cursor.
 * - seq > lastBroadcastSeq + 1    -> recover (lastBroadcastSeq, seq] from PostgreSQL in order.
 */
export class MatchPublicationCoordinator {
  private lastBroadcastSeq: bigint;
  private pendingTargetSeq: bigint | null = null;
  private pendingFromReconcile = false;
  private activeDrain: Promise<void> | null = null;
  private reconciling = false;
  private closed = false;

  constructor(
    private readonly matchId: string,
    initialLastSeq: bigint,
    private readonly dataAccess: WsDataAccess,
    private readonly batchSize: number,
    private readonly callbacks: PublicationCallbacks,
  ) {
    this.lastBroadcastSeq = initialLastSeq;
  }

  getLastBroadcastSeq(): bigint {
    return this.lastBroadcastSeq;
  }

  close(): void {
    this.closed = true;
    this.pendingTargetSeq = null;
  }

  /**
   * Coalesces a committed delivery notification (seq hint). Always resolves promptly
   * without throwing back to the simulator; transient DB errors are retried via reconcile().
   */
  notifyCommitted(seq: bigint): Promise<void> {
    if (this.closed) return Promise.resolve();

    if (seq <= this.lastBroadcastSeq && this.pendingTargetSeq === null && !this.activeDrain) {
      this.callbacks.onDuplicateIgnored();
      return Promise.resolve();
    }

    if (this.pendingTargetSeq === null || seq > this.pendingTargetSeq) {
      this.pendingTargetSeq = seq;
    }

    return this.ensureDraining();
  }

  /**
   * Checks PostgreSQL `matches.last_seq` for any committed deliveries missed by immediate
   * post-commit notifications. Non-overlapping per match.
   */
  async reconcile(): Promise<void> {
    if (this.closed || this.reconciling) return;
    this.reconciling = true;
    try {
      const dbLastSeq = await this.dataAccess.getMatchLastSeq(this.matchId);
      if (this.closed) return;
      if (dbLastSeq === null) {
        this.callbacks.onReconcileRun(0);
        return;
      }
      if (dbLastSeq <= this.lastBroadcastSeq) {
        this.callbacks.onReconcileRun(0);
        return;
      }
      if (this.pendingTargetSeq === null || dbLastSeq > this.pendingTargetSeq) {
        this.pendingTargetSeq = dbLastSeq;
      }
      this.pendingFromReconcile = true;
      await this.ensureDraining();
    } catch (err: unknown) {
      this.callbacks.onReconcileError();
      console.error(
        `[ws] Reconciliation error match=${this.matchId}:`,
        err instanceof Error ? err.message : 'Unknown error',
      );
    } finally {
      this.reconciling = false;
    }
  }

  private ensureDraining(): Promise<void> {
    if (this.activeDrain) return this.activeDrain;

    this.activeDrain = (async () => {
      while (!this.closed && this.pendingTargetSeq !== null) {
        const target = this.pendingTargetSeq;
        const fromReconcile = this.pendingFromReconcile;
        this.pendingTargetSeq = null;
        this.pendingFromReconcile = false;

        try {
          const recovered = await this.publishUpTo(target, fromReconcile);
          if (fromReconcile) {
            this.callbacks.onReconcileRun(recovered);
          }
        } catch (err: unknown) {
          if (fromReconcile) {
            this.callbacks.onReconcileError();
          }
          console.error(
            `[ws] Publication error match=${this.matchId} targetSeq=${target.toString()}:`,
            err instanceof Error ? err.message : 'Unknown error',
          );
          // Do not spin tightly on a failing database; wait for next notification or reconcile().
          break;
        }
      }
    })().finally(() => {
      this.activeDrain = null;
    });

    return this.activeDrain;
  }

  private async publishUpTo(targetSeq: bigint, fromReconcile: boolean): Promise<number> {
    if (this.closed) return 0;

    if (targetSeq <= this.lastBroadcastSeq) {
      if (!fromReconcile) {
        this.callbacks.onDuplicateIgnored();
      }
      return 0;
    }

    const expectedNext = this.lastBroadcastSeq + 1n;
    const isGap = targetSeq > expectedNext;
    let recoveredCount = 0;

    while (!this.closed && this.lastBroadcastSeq < targetSeq) {
      const batch = await this.dataAccess.fetchBalls(
        this.matchId,
        this.lastBroadcastSeq,
        targetSeq,
        this.batchSize,
      );
      if (batch.length === 0) {
        break;
      }

      for (const ball of batch) {
        if (this.closed) break;
        const seqBig = BigInt(ball.seq);
        if (seqBig <= this.lastBroadcastSeq) {
          this.callbacks.onDuplicateIgnored();
          continue;
        }
        if (seqBig > this.lastBroadcastSeq + 1n) {
          console.error(
            `[ws] Unexpected sequence gap in DB batch match=${this.matchId}: expected=${(this.lastBroadcastSeq + 1n).toString()} got=${seqBig.toString()}`,
          );
          return recoveredCount;
        }

        const t0 = performance.now();
        const envelope = serializeBallEnvelope(ball);
        this.lastBroadcastSeq = seqBig;
        this.callbacks.onBroadcast(this.matchId, envelope, performance.now() - t0);
        recoveredCount += 1;
      }
    }

    if (!fromReconcile && isGap && recoveredCount > 1) {
      this.callbacks.onGapRecovered(recoveredCount - 1);
    }

    return recoveredCount;
  }
}
