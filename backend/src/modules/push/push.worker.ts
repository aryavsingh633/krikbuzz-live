import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '../../generated/prisma/client.js';
import { computeRetryBackoffMs } from '../commentary/ai-job.worker.js';
import {
  claimPendingPushJobs,
  finalizePushJob,
  prepareAndFetchPushTargets,
  recordPushDeliveryOutcome,
} from './push.repository.js';
import type { PushSender } from './push.types.js';

export interface PushWorkerConfig {
  readonly enabled: boolean;
  readonly configured: boolean;
  readonly concurrency: number;
  readonly requestTimeoutMs: number;
  readonly ttlSeconds: number;
  readonly leaseMs: number;
  readonly pollIntervalMs?: number;
  readonly workerId?: string;
  readonly matchId?: string;
}

export interface PushWorkerRunStats {
  claimed: number;
  accepted: number;
  expiredSubs: number;
  retried: number;
  failed: number;
}

/**
 * Dedicated PostgreSQL-backed Web Push delivery worker (completely decoupled from AI quotas).
 * - Claims wicket jobs via `FOR UPDATE SKIP LOCKED` + monotonic `fencing_epoch`.
 * - Sends outbound HTTPS push requests strictly outside DB transactions with bounded concurrency.
 * - Rechecks subscription eligibility immediately before send; expires overdue jobs cleanly.
 */
export class PushNotificationWorker {
  readonly workerId: string;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private inFlight: Promise<void> | null = null;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly sender: PushSender,
    private readonly config: PushWorkerConfig,
  ) {
    this.workerId = config.workerId ?? `push-worker-${randomUUID().slice(0, 12)}`;
  }

  start(): void {
    if (this.running) return;
    if (!this.config.enabled) {
      console.log('[push-worker] Disabled via PUSH_ENABLED=false');
      return;
    }
    if (!this.config.configured) {
      console.warn('[push-worker] Not started: missing VAPID configuration');
      return;
    }
    this.running = true;
    const pollMs = Math.max(250, this.config.pollIntervalMs ?? 1_000);
    this.timer = setInterval(() => {
      void this.tick();
    }, pollMs);
    this.timer.unref();
    console.log(
      `[push-worker] Started workerId=${this.workerId} concurrency=${this.config.concurrency}`,
    );
  }

  private async tick(): Promise<void> {
    if (!this.running || this.inFlight) return;
    const task = this.runOnce()
      .then(() => undefined)
      .catch((err: unknown) => {
        console.warn(
          '[push-worker] Poll tick error:',
          err instanceof Error ? err.message : 'Unknown error',
        );
      })
      .finally(() => {
        this.inFlight = null;
      });
    this.inFlight = task;
    await task;
  }

  async runOnce(): Promise<PushWorkerRunStats> {
    const claimed = await claimPendingPushJobs(this.prisma, {
      workerId: this.workerId,
      limit: 2,
      leaseMs: this.config.leaseMs,
      matchId: this.config.matchId,
    });
    const stats: PushWorkerRunStats = {
      claimed: claimed.length,
      accepted: 0,
      expiredSubs: 0,
      retried: 0,
      failed: 0,
    };
    if (claimed.length === 0) return stats;

    const maxConc = Math.max(1, Math.min(20, this.config.concurrency));
    for (const job of claimed) {
      const targets = await prepareAndFetchPushTargets(this.prisma, job, 100);
      let cursor = 0;

      const runSlot = async () => {
        while (cursor < targets.length) {
          const idx = cursor;
          cursor += 1;
          const target = targets[idx]!;
          const result = await this.sender.send(
            target,
            job.payload,
            this.config.ttlSeconds,
            this.config.requestTimeoutMs,
          );
          const outcome = await recordPushDeliveryOutcome(this.prisma, {
            deliveryId: target.deliveryId,
            subscriptionId: target.subscriptionId,
            attemptsAfter: target.attempts + 1,
            maxAttempts: job.maxAttempts,
            result,
            retryBackoffMs: computeRetryBackoffMs(target.attempts + 1),
          });
          if (outcome === 'ACCEPTED') stats.accepted += 1;
          else if (outcome === 'EXPIRED_SUB') stats.expiredSubs += 1;
          else if (outcome === 'RETRY') stats.retried += 1;
          else stats.failed += 1;
        }
      };

      await Promise.all(
        Array.from({ length: Math.min(maxConc, targets.length) }, () => runSlot()),
      );
      await finalizePushJob(this.prisma, job, this.workerId);
    }

    return stats;
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.inFlight) {
      await this.inFlight;
    }
  }
}
