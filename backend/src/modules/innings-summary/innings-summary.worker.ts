import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '../../generated/prisma/client.js';
import {
  computeQuotaDeferralBackoffMs,
  computeRetryBackoffMs,
  isRecoverableQuotaErrorCode,
} from '../commentary/ai-job.worker.js';
import {
  claimPendingInningsSummaryJobs,
  completeInningsSummaryJobAndPersist,
  deferInningsSummaryJobWithoutPenalty,
  failOrRetryInningsSummaryJob,
  loadCompletedInningsSummaryContext,
  markInningsSummaryJobDoneIfSummaryExists,
} from './innings-summary.repository.js';
import type { InningsSummaryService } from './innings-summary.service.js';
import type { InningsSummaryBroadcastEvent } from './innings-summary.types.js';

/** Uses longer bounded backoff for transient network/timeout blips so 3 attempts aren't burned in ~20s. */
export function computeSummaryRetryBackoffMs(
  attempt: number,
  errorCode: string,
  random: () => number = Math.random,
): number {
  if (errorCode === 'AI_NETWORK_ERROR' || errorCode === 'AI_TIMEOUT') {
    const base = Math.min(180_000, 30_000 * 3 ** Math.max(0, attempt - 1)); // 30s -> 90s -> 180s
    return Math.round(base * (0.8 + random() * 0.4));
  }
  return computeRetryBackoffMs(attempt, random);
}

export interface InningsSummaryWorkerConfig {
  readonly enabled: boolean;
  readonly hasCredentialsAndModel: boolean;
  readonly pollIntervalMs: number;
  readonly leaseMs: number;
  readonly workerId?: string;
  readonly matchId?: string;
}

/**
 * Dedicated PostgreSQL-backed worker for `INNINGS_SUMMARY` jobs.
 *
 * Scheduling & starvation guarantee:
 * - Polls `job_type = 'INNINGS_SUMMARY'` separately from `COMMENTARY`, so a 200-job
 *   commentary backlog can NEVER starve innings summaries.
 * - Shares the exact same `DurableAiBudgetManager` across moderation, Ask, commentary,
 *   and summaries (zero uncoordinated quota managers).
 * - External AI requests run completely outside database transactions.
 * - Local quota exhaustion defers jobs WITHOUT consuming retry attempts.
 */
export class AiInningsSummaryWorker {
  readonly workerId: string;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private inFlight: Promise<void> | null = null;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly service: InningsSummaryService,
    private readonly config: InningsSummaryWorkerConfig,
    private readonly onSummaryCommitted?: (event: InningsSummaryBroadcastEvent) => void,
  ) {
    this.workerId = config.workerId ?? `summary-worker-${randomUUID().slice(0, 12)}`;
  }

  start(): void {
    if (this.running) return;
    if (!this.config.enabled) {
      console.log('[innings-summary-worker] Disabled via AI_SUMMARY_ENABLED=false');
      return;
    }
    if (!this.config.hasCredentialsAndModel) {
      console.warn(
        '[innings-summary-worker] Not started: missing AI credentials or summary model',
      );
      return;
    }
    this.running = true;
    this.timer = setInterval(() => {
      void this.tick();
    }, Math.max(200, this.config.pollIntervalMs));
    this.timer.unref();
    console.log(`[innings-summary-worker] Started workerId=${this.workerId}`);
  }

  private async tick(): Promise<void> {
    if (!this.running || this.inFlight) return;
    const task = this.runOnce()
      .then(() => undefined)
      .catch((err: unknown) => {
        console.warn(
          '[innings-summary-worker] Poll tick error:',
          err instanceof Error ? err.message : 'Unknown error',
        );
      })
      .finally(() => {
        this.inFlight = null;
      });
    this.inFlight = task;
    await task;
  }

  async runOnce(): Promise<{ claimed: number; completed: number; retried: number; deferred: number; failed: number }> {
    const claimed = await claimPendingInningsSummaryJobs(this.prisma, {
      workerId: this.workerId,
      limit: 1,
      leaseMs: this.config.leaseMs,
      matchId: this.config.matchId,
    });
    if (claimed.length === 0) {
      return { claimed: 0, completed: 0, retried: 0, deferred: 0, failed: 0 };
    }

    let completed = 0;
    let retried = 0;
    let deferred = 0;
    let failed = 0;

    for (const job of claimed) {
      // Strictly never regenerate or consume AI quota if a canonical summary already exists.
      const alreadySaved = await markInningsSummaryJobDoneIfSummaryExists(
        this.prisma,
        job,
        this.workerId,
      );
      if (alreadySaved) {
        completed += 1;
        continue;
      }

      const context = await loadCompletedInningsSummaryContext(this.prisma, job.payload);
      if (!context) {
        const res = await failOrRetryInningsSummaryJob(this.prisma, {
          job,
          workerId: this.workerId,
          reasonCode: 'COMPLETED_INNINGS_NOT_FOUND',
          backoffMs: computeSummaryRetryBackoffMs(job.attempts, 'COMPLETED_INNINGS_NOT_FOUND'),
          permanent: true,
        });
        if (res === 'FAILED') failed += 1;
        continue;
      }

      const gen = await this.service.generateSummary(context, {
        previousValidationError: job.lastError ?? null,
      });
      if (!gen.ok) {
        if (isRecoverableQuotaErrorCode(gen.errorCode)) {
          const didDefer = await deferInningsSummaryJobWithoutPenalty(this.prisma, {
            job,
            workerId: this.workerId,
            reasonCode: gen.errorCode,
            delayMs: computeQuotaDeferralBackoffMs(gen.retryAfterMs),
          });
          if (didDefer) deferred += 1;
          continue;
        }
        const res = await failOrRetryInningsSummaryJob(this.prisma, {
          job,
          workerId: this.workerId,
          reasonCode: gen.errorCode,
          backoffMs: gen.retryAfterMs ?? computeSummaryRetryBackoffMs(job.attempts, gen.errorCode),
          permanent: gen.permanent,
        });
        if (res === 'FAILED') failed += 1;
        else if (res === 'RETRIED') retried += 1;
        continue;
      }

      const saved = await completeInningsSummaryJobAndPersist(this.prisma, {
        job,
        workerId: this.workerId,
        highlights: gen.highlights,
        snapshot: context.snapshot,
        provider: gen.provider,
        model: gen.model,
      });
      if (!saved) {
        // Stale fencing epoch — silently ignored without overwriting newer owner.
        continue;
      }

      completed += 1;
      if (this.onSummaryCommitted) {
        const event: InningsSummaryBroadcastEvent = {
          type: 'innings.summary',
          matchId: saved.dto.matchId,
          cycleNumber: saved.dto.cycleNumber,
          inningsNumber: saved.dto.inningsNumber,
          terminalSeq: saved.dto.terminalSeq,
          summary: saved.dto,
        };
        try {
          this.onSummaryCommitted(event);
        } catch (err) {
          console.warn(
            '[innings-summary-worker] Post-commit broadcast listener failed:',
            err instanceof Error ? err.message : 'Unknown error',
          );
        }
      }
    }

    return { claimed: claimed.length, completed, retried, deferred, failed };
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
