import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '../../generated/prisma/client.js';
import {
  claimPendingCommentaryJobs,
  claimReadyCommentaryBatchAtomic,
  completeCommentaryJobAndPersist,
  deferCommentaryJobWithoutAttemptPenalty,
  failOrRetryCommentaryJob,
  getCommentaryQueueStats,
  reconcileDeferredCommentaryJobs,
} from './ai-job.repository.js';
import type { CommentaryService } from './commentary.service.js';
import type { CommentaryBroadcastEvent, CommentaryQueueStats } from './commentary.types.js';

export interface CommentaryWorkerConfig {
  enabled: boolean;
  hasCredentialsAndModel: boolean;
  batchSize: number;
  batchWaitMs: number;
  maxConcurrent: number;
  leaseMs: number;
  maxAttempts?: number;
  maxPendingBacklog?: number;
  /** Only reconcile missing commentary jobs for deliveries created on/after this timestamp. */
  eligibleSince?: Date;
  workerId?: string;
  matchId?: string;
}

export interface CommentaryBatchTelemetry {
  claimed: number;
  completed: number;
  retried: number;
  failed: number;
  deferred: number;
  oldestDueAgeMs: number;
  generationLatencyMs: number;
  totalTokens: number | null;
}

export function computeRetryBackoffMs(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(120_000, 5_000 * 3 ** Math.max(0, attempt - 1)); // 5s -> 15s -> 45s -> 120s
  const jitter = 0.8 + random() * 0.4;
  return Math.round(base * jitter);
}

const MIN_QUOTA_DEFERRAL_MS = 1_000;
const MAX_QUOTA_DEFERRAL_MS = 15 * 60_000;
const DEFAULT_MISSING_RETRY_AFTER_MS = 15_000;

/**
 * Classifies recoverable quota/rate-limit errors that must NOT consume ordinary generation
 * retry attempts (`BUDGET_*` local quota deferrals and upstream HTTP 429 `AI_RATE_LIMITED`).
 */
export function isRecoverableQuotaErrorCode(errorCode: string): boolean {
  return errorCode.startsWith('BUDGET_') || errorCode === 'AI_RATE_LIMITED';
}

/**
 * Computes bounded backoff with jitter for recoverable quota deferrals:
 * - Honors provider/ledger `retryAfterMs` (clamped `[1s, 15m]`) + small positive jitter (0..500ms)
 *   to prevent synchronized thundering-herd retries across replicas.
 * - Falls back to bounded jittered backoff (`12s–18s`) when `Retry-After` is absent.
 */
export function computeQuotaDeferralBackoffMs(
  retryAfterMs: number | null,
  random: () => number = Math.random,
): number {
  if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    const clamped = Math.min(MAX_QUOTA_DEFERRAL_MS, Math.max(MIN_QUOTA_DEFERRAL_MS, Math.round(retryAfterMs)));
    return clamped + Math.round(random() * 500);
  }
  return Math.round(DEFAULT_MISSING_RETRY_AFTER_MS * (0.8 + random() * 0.4));
}

export type CommentaryWorkerState =
  | 'DISABLED'
  | 'BLOCKED_MISSING_CREDENTIALS_OR_MODEL'
  | 'RUNNING'
  | 'STOPPED';

export interface CommentaryRuntimeStatus {
  mode: 'disabled' | 'pending' | 'active' | 'unavailable';
  enabled: boolean;
  configured: boolean;
  workerState: CommentaryWorkerState;
  pendingJobs: number;
  failedJobs: number;
  lastErrorCode: string | null;
}

/** Pure helper deciding whether a worker poll tick should flush immediately or keep accumulating a batch. */
export function shouldFlushCommentaryBatch(
  readiness: { dueCount: number; oldestDueAgeMs: number; expiredProcessingCount: number },
  batchSize: number,
  batchWaitMs: number,
): boolean {
  if (readiness.expiredProcessingCount > 0) return true;
  if (readiness.dueCount === 0) return false;
  return readiness.dueCount >= batchSize || readiness.oldestDueAgeMs >= batchWaitMs;
}

/**
 * Persistent PostgreSQL-backed background AI commentary worker.
 * - Claims batches with short `FOR UPDATE SKIP LOCKED` transactions + `fencing_epoch`.
 * - Respects `batchSize` & `batchWaitMs` so 2s simulator balls batch properly instead of
 *   burning free-tier RPM/RPD quotas on 1-ball requests.
 * - Runs LLM requests completely outside DB transactions or simulator locks.
 * - Never spin-retries jobs when credentials/model are missing (prevents wiping queue to FAILED).
 * - Uses bounded exponential backoff + jitter and honors HTTP 429 `Retry-After`.
 * - Emits non-blocking post-commit WS commentary events.
 */
export class AiCommentaryWorker {
  readonly workerId: string;
  private timer: NodeJS.Timeout | null = null;
  private activeLoops = 0;
  private running = false;
  private stopPromise: Promise<void> | null = null;
  private readonly inflight = new Set<Promise<void>>();
  private lastStatsLogMs = 0;
  private lastReconcileMs = 0;
  private tickCounter = 0;
  private lastErrorCode: string | null = null;
  private lastSuccessAtMs = 0;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly service: CommentaryService,
    private readonly config: CommentaryWorkerConfig,
    private readonly onCommentaryCommitted?: (event: CommentaryBroadcastEvent) => void,
  ) {
    this.workerId = config.workerId ?? `comm-worker-${randomUUID().slice(0, 12)}`;
  }

  start(): void {
    if (this.running) return;
    if (!this.config.enabled) {
      console.log('[commentary-worker] Disabled via AI_COMMENTARY_ENABLED=false');
      return;
    }
    if (!this.config.hasCredentialsAndModel) {
      console.warn(
        '[commentary-worker] Not started: missing AI credentials or commentary model (jobs will not be retried into FAILED)',
      );
      return;
    }

    this.running = true;
    const pollMs = Math.max(250, Math.min(1_000, Math.floor(this.config.batchWaitMs / 2)));
    this.timer = setInterval(() => {
      void this.tick();
    }, pollMs);
    this.timer.unref();
    console.log(
      `[commentary-worker] Started workerId=${this.workerId} batchSize=${this.config.batchSize} maxConcurrent=${this.config.maxConcurrent}`,
    );
  }

  /**
   * Executes one claim-process-persist batch cycle (also directly callable in integration tests).
   * Pass `useAtomicBatchGate: true` (default in `tick()`) to prevent multi-instance batch splitting.
   */
  async runOnce(options: { useAtomicBatchGate?: boolean; preferRecent?: boolean } = {}): Promise<CommentaryBatchTelemetry> {
    let claimed;
    let oldestDueAgeMs = 0;
    if (options.useAtomicBatchGate) {
      const gated = await claimReadyCommentaryBatchAtomic(this.prisma, {
        workerId: this.workerId,
        batchSize: this.config.batchSize,
        batchWaitMs: this.config.batchWaitMs,
        leaseMs: this.config.leaseMs,
        matchId: this.config.matchId,
        preferRecent: options.preferRecent,
      });
      claimed = gated.jobs;
      oldestDueAgeMs = gated.oldestDueAgeMs;
    } else {
      claimed = await claimPendingCommentaryJobs(this.prisma, {
        workerId: this.workerId,
        batchSize: this.config.batchSize,
        leaseMs: this.config.leaseMs,
        matchId: this.config.matchId,
      });
    }
    if (claimed.length === 0) {
      return {
        claimed: 0,
        completed: 0,
        retried: 0,
        failed: 0,
        deferred: 0,
        oldestDueAgeMs,
        generationLatencyMs: 0,
        totalTokens: null,
      };
    }

    const result = await this.service.generateBatch(claimed);
    const generationLatencyMs = result.generationLatencyMs ?? 0;
    const totalTokens = result.totalTokens ?? null;
    let completed = 0;
    let retried = 0;
    let failed = 0;
    let deferred = 0;

    if (result.batchErrorCode) {
      this.lastErrorCode = result.batchErrorCode;
      const isQuotaDeferral = isRecoverableQuotaErrorCode(result.batchErrorCode);
      for (const job of claimed) {
        if (isQuotaDeferral) {
          // Local quota limits (BUDGET_*) and upstream HTTP 429 (AI_RATE_LIMITED) are recoverable
          // capacity deferrals — preserve ordinary generation retry attempts for real errors.
          const deferOutcome = await deferCommentaryJobWithoutAttemptPenalty(this.prisma, {
            job,
            workerId: this.workerId,
            reason: result.batchErrorCode,
            backoffMs: computeQuotaDeferralBackoffMs(result.retryAfterMs),
          });
          if (deferOutcome === 'DEFERRED') {
            retried += 1;
            deferred += 1;
          }
        } else {
          const backoffMs =
            result.retryAfterMs !== null
              ? Math.max(result.retryAfterMs, 1_000)
              : computeRetryBackoffMs(job.attempts);
          const outcome = await failOrRetryCommentaryJob(this.prisma, {
            job,
            workerId: this.workerId,
            errorCode: result.batchErrorCode,
            permanent: result.permanent,
            backoffMs,
          });
          if (outcome === 'RETRIED') retried += 1;
          else if (outcome === 'FAILED') failed += 1;
        }
      }
      return {
        claimed: claimed.length,
        completed,
        retried,
        failed,
        deferred,
        oldestDueAgeMs,
        generationLatencyMs,
        totalTokens,
      };
    }

    for (const job of claimed) {
      const ok = result.accepted.get(job.payload.seq);
      if (ok) {
        const saved = await completeCommentaryJobAndPersist(this.prisma, {
          job,
          workerId: this.workerId,
          text: ok.text,
          model: ok.model,
        });
        if (saved) {
          completed += 1;
          this.lastErrorCode = null;
          this.lastSuccessAtMs = Date.now();
          this.emitBroadcast({
            type: 'commentary',
            matchId: saved.matchId,
            ballSeq: saved.ballSeq,
            text: saved.text,
            model: saved.model,
            createdAt: saved.createdAt,
          });
        }
      } else {
        const reason = result.rejectedSeqs.get(job.payload.seq) ?? 'VALIDATION_FAILED';
        const outcome = await failOrRetryCommentaryJob(this.prisma, {
          job,
          workerId: this.workerId,
          errorCode: reason,
          permanent: false,
          backoffMs: computeRetryBackoffMs(job.attempts),
        });
        if (outcome === 'RETRIED') retried += 1;
        else if (outcome === 'FAILED') failed += 1;
      }
    }

    return {
      claimed: claimed.length,
      completed,
      retried,
      failed,
      deferred,
      oldestDueAgeMs,
      generationLatencyMs,
      totalTokens,
    };
  }

  private emitBroadcast(event: CommentaryBroadcastEvent): void {
    if (!this.onCommentaryCommitted) return;
    try {
      this.onCommentaryCommitted(event);
    } catch {
      // Broadcast errors never roll back committed commentary; WS reconciliation recovers it.
      console.warn('[commentary-worker] Post-commit broadcast hook failed');
    }
  }

  private async tick(): Promise<void> {
    if (!this.running || this.activeLoops >= this.config.maxConcurrent) return;
    this.activeLoops += 1;
    this.tickCounter += 1;
    // Alternate recent-first when catching up from backlog (>2x batchSize) so live viewers get
    // fresh commentary while regular FIFO ticks prevent older eligible deliveries from starving.
    const preferRecent = this.tickCounter % 2 === 0;

    const p: Promise<void> = (async () => {
      // Periodically promote durable DEFERRED_BACKLOG_PRESSURE rows as active queue headroom opens.
      // Works across restarts, failovers, and enable/disable toggles (no eligibleSince blind spot).
      const nowMs = Date.now();
      if (this.config.matchId && nowMs - this.lastReconcileMs >= 5_000) {
        this.lastReconcileMs = nowMs;
        await reconcileDeferredCommentaryJobs(this.prisma, {
          matchId: this.config.matchId,
          maxPendingBacklog: this.config.maxPendingBacklog ?? 200,
          limit: this.config.batchSize * 2,
        });
      }

      // Single locked transaction checks batchSize/batchWaitMs AND claims atomically so two
      // backend instances cannot split one ready batch into partial LLM calls.
      await this.runOnce({ useAtomicBatchGate: true, preferRecent });
    })()
      .then(() => undefined)
      .catch((err: unknown) => {
        this.lastErrorCode = 'WORKER_TICK_ERROR';
        console.warn(
          '[commentary-worker] Tick error:',
          err instanceof Error ? err.message : 'Unknown error',
        );
      })
      .finally(async () => {
        this.activeLoops = Math.max(0, this.activeLoops - 1);
        this.inflight.delete(p);
        const now = Date.now();
        if (now - this.lastStatsLogMs >= 60_000) {
          this.lastStatsLogMs = now;
          try {
            const stats = await getCommentaryQueueStats(this.prisma);
            if (stats.pending > 50 || stats.failed > 0) {
              console.warn(
                `[commentary-worker] Backlog pending=${stats.pending} processing=${stats.processing} failed=${stats.failed} oldestPendingAgeSec=${stats.oldestPendingAgeSec ?? 0}`,
              );
            }
          } catch {
            // non-fatal observability read
          }
        }
      });

    this.inflight.add(p);
  }

  async getStats(): Promise<CommentaryQueueStats> {
    return getCommentaryQueueStats(this.prisma);
  }

  getWorkerState(): CommentaryWorkerState {
    if (!this.config.enabled) return 'DISABLED';
    if (!this.config.hasCredentialsAndModel) return 'BLOCKED_MISSING_CREDENTIALS_OR_MODEL';
    return this.running ? 'RUNNING' : 'STOPPED';
  }

  async getStatus(): Promise<CommentaryRuntimeStatus> {
    const workerState = this.getWorkerState();
    const configured = this.config.hasCredentialsAndModel;
    const stats = await getCommentaryQueueStats(this.prisma);

    let mode: CommentaryRuntimeStatus['mode'] = 'pending';
    if (!this.config.enabled) {
      mode = 'disabled';
    } else if (!configured || this.lastErrorCode !== null) {
      mode = 'unavailable';
    } else if (this.lastSuccessAtMs > 0 || stats.done > 0) {
      mode = 'active';
    }

    return {
      mode,
      enabled: this.config.enabled,
      configured,
      workerState,
      pendingJobs: stats.pending + stats.processing,
      failedJobs: stats.failed,
      lastErrorCode: this.lastErrorCode,
    };
  }

  async stop(timeoutMs = 5_000): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }

    this.stopPromise = (async () => {
      if (this.inflight.size === 0) return;
      const deadline = new Promise<void>((resolve) => {
        const t = setTimeout(resolve, timeoutMs);
        t.unref();
      });
      await Promise.race([Promise.allSettled([...this.inflight]), deadline]);
    })();

    return this.stopPromise;
  }
}
