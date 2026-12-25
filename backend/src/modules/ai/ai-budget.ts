import type { AiProviderName } from './ai.errors.js';

export type AiFeature = 'moderation' | 'commentary' | 'ask' | 'innings_summary';

export interface AiBudgetConfig {
  readonly provider: AiProviderName;
  readonly maxRequestsPerMinute: number;
  readonly maxRequestsPerDay: number;
  readonly maxTokensPerMinute: number;
  /** Daily token ceiling across all features (optional; protects Groq 200k TPD free tier). */
  readonly maxTokensPerDay?: number;
  readonly maxConcurrent: number;
  /** Capacity reserved strictly for interactive features (moderation & Ask the Match). */
  readonly interactiveReservedRpm: number;
  readonly interactiveReservedRpd: number;
  readonly interactiveReservedTpm?: number;
  readonly interactiveReservedTpd?: number;
  readonly interactiveReservedConcurrent?: number;
  /** Optional background RPM/RPD/TPM/TPD cushion kept free by commentary so innings summaries are never starved. */
  readonly summaryReservedBackgroundRpm?: number;
  readonly summaryReservedBackgroundRpd?: number;
  readonly summaryReservedBackgroundTpm?: number;
  readonly summaryReservedBackgroundTpd?: number;
  /** Optional per-feature RPM ceilings. */
  readonly featureMaxRpm?: Partial<Record<AiFeature, number>>;
}

export type AiUsageOutcomeKind = 'SUCCEEDED' | 'FAILED' | 'UNKNOWN';

export interface AiReservationSettleInput {
  readonly outcome: AiUsageOutcomeKind;
  readonly actualTokens?: number;
  readonly statusCode?: number | null;
  readonly retryAfterMs?: number | null;
}

export interface AiBudgetReservation {
  readonly feature: AiFeature;
  readonly estimatedTokens: number;
  readonly eventId?: string;
  /** Reconciles token usage synchronously (in-memory) or asynchronously (durable ledger). */
  release(actualTokens?: number): void;
  /** Settles outcome, status code, retryAfterMs, and actual token usage durably when supported. */
  settle?(input: AiReservationSettleInput): Promise<void>;
}

export interface AiQuotaController {
  tryAcquireAsync(
    feature: AiFeature,
    estimatedTokens: number,
    model?: string,
  ): Promise<AiBudgetAcquireResult | AiBudgetDeniedResult>;
  recordProviderRateLimit(retryAfterMs?: number | null): void;
  snapshotAsync(): Promise<AiBudgetSnapshot>;
}

export const MEASURED_AVG_DELIVERIES_PER_INNINGS = 117.1;
export const MEASURED_AVG_SUMMARY_TOKENS = 842.4;
export const CALIBRATED_ASK_ESTIMATED_TOKENS = 520;
export const CALIBRATED_SUMMARY_ESTIMATED_TOKENS = 900;

export function isReasoningModelName(model: string): boolean {
  const lower = model.trim().toLowerCase();
  return lower.startsWith('openai/gpt-oss-') || lower.includes('reasoning') || lower.includes('-r1');
}

/**
 * Shared token estimator for ball commentary batches used by both the runtime quota
 * reservation (`commentary.service.ts`) and capacity planning (`assessCommentaryCapacity()`).
 * Accounts for prompt framing, per-ball compact input, structured JSON output, and optional
 * low-effort reasoning token overhead.
 */
export function estimateCommentaryBatchTokens(
  batchSize: number,
  options: { model?: string; compact?: boolean; isReasoningModel?: boolean } = {},
): number {
  const count = Math.max(1, Math.round(batchSize));
  const compact = options.compact ?? true;
  const reasoning =
    options.isReasoningModel ?? (options.model ? isReasoningModelName(options.model) : true);

  if (!compact) {
    return 280 + count * 160;
  }
  if (reasoning) {
    // Compact prompt (~140 fixed + ~48/ball in) + JSON output (~18 + ~24/ball out)
    // + low-effort reasoning (~140 + ~12/ball) + ~15% safety headroom.
    return Math.ceil((298 + count * 84) * 1.12);
  }
  // Compact prompt on a non-reasoning model (zero internal thought tokens) + ~12% headroom.
  return Math.ceil((155 + count * 68) * 1.12);
}

/**
 * Computes realistic effective batch size given ball cadence and batch wait window.
 * If 1 ball arrives every 2,000 ms and batchWaitMs is 2,500 ms, a flush fires after only
 * ~2 balls even when batchSize is 5.
 */
export function computeEffectiveBatchSize(
  configuredBatchSize: number,
  simulatorIntervalMs: number,
  batchWaitMs?: number,
): number {
  const maxB = Math.max(1, configuredBatchSize);
  if (batchWaitMs === undefined || simulatorIntervalMs <= 0) return maxB;
  const arrivalsInWindow = Math.floor(batchWaitMs / simulatorIntervalMs) + 1;
  return Math.max(1, Math.min(maxB, arrivalsInWindow));
}

export interface CommentaryCapacityAssessment {
  readonly simulatorIntervalMs: number;
  readonly batchSize: number;
  readonly effectiveBatchSize: number;
  readonly dailyDeliveries: number;
  readonly dailyBatches: number;
  readonly dailyBatchesWithRetries: number;
  readonly estimatedTokensPerBatch: number;
  readonly estimatedDailyTokens: number;
  readonly dailyInningsSummaries: number;
  readonly estimatedDailySummaryTokens: number;
  readonly backgroundRpdCap: number;
  readonly backgroundTpdCap: number;
  readonly totalNonInteractiveReqs: number;
  readonly totalNonInteractiveTokens: number;
  readonly totalDailyRequestsRequired: number;
  readonly totalDailyTokensRequired: number;
  readonly requiredRpm: number;
  readonly requiredTpm: number;
  readonly requestCoveragePct: number;
  readonly tokenCoveragePct: number;
  readonly supportsContinuousCoverage: boolean;
}

/**
 * Computes whether the configured provider quota can sustain uninterrupted 24/7 AI commentary
 * AND automatic AI innings summaries using measured workload evidence:
 * - Default ~117.1 deliveries per completed T20 innings (measured across 112 innings).
 * - Realistic `effectiveBatchSize` (never blindly assumes `batchSize` is achieved).
 * - Separate commentary vs. summary retry amplification factors.
 * Never hides quota shortfalls or treats deterministic text as AI commentary coverage.
 */
export function assessCommentaryCapacity(params: {
  simulatorIntervalMs: number;
  batchSize: number;
  batchWaitMs?: number;
  effectiveBatchSize?: number;
  maxRequestsPerDay: number;
  maxTokensPerDay: number;
  interactiveReservedRpd: number;
  interactiveReservedTpd: number;
  retryOverheadFactor?: number;
  summaryRetryOverheadFactor?: number;
  summaryTokensPerRequest?: number;
  avgDeliveriesPerInnings?: number;
  isReasoningModel?: boolean;
  compactPrompt?: boolean;
  maxOvers?: number;
}): CommentaryCapacityAssessment {
  const retryFactor = params.retryOverheadFactor ?? 1.1;
  const summaryRetryFactor = params.summaryRetryOverheadFactor ?? 1.1;
  const avgDeliveriesPerInnings =
    params.avgDeliveriesPerInnings ??
    (params.maxOvers ? Math.max(10, Math.round(params.maxOvers * 5.855)) : MEASURED_AVG_DELIVERIES_PER_INNINGS);
  const summaryTokensPerRequest = params.summaryTokensPerRequest ?? CALIBRATED_SUMMARY_ESTIMATED_TOKENS;
  const effectiveBatchSize = Math.max(
    1,
    params.effectiveBatchSize ??
      computeEffectiveBatchSize(params.batchSize, params.simulatorIntervalMs, params.batchWaitMs),
  );
  const dailyDeliveries = Math.round(86_400_000 / Math.max(100, params.simulatorIntervalMs));
  const dailyBatches = Math.ceil(dailyDeliveries / effectiveBatchSize);
  const dailyBatchesWithRetries = Math.ceil(dailyBatches * retryFactor);
  const estimatedTokensPerBatch = estimateCommentaryBatchTokens(effectiveBatchSize, {
    compact: params.compactPrompt ?? true,
    isReasoningModel: params.isReasoningModel ?? true,
  });
  const dailyInningsSummaries = Math.ceil((dailyDeliveries / avgDeliveriesPerInnings) * summaryRetryFactor);
  const estimatedDailySummaryTokens = Math.round(dailyInningsSummaries * summaryTokensPerRequest);
  const estimatedDailyTokens = dailyBatchesWithRetries * estimatedTokensPerBatch;
  const backgroundRpdCap = Math.max(0, params.maxRequestsPerDay - params.interactiveReservedRpd);
  const backgroundTpdCap = Math.max(0, params.maxTokensPerDay - params.interactiveReservedTpd);
  const totalNonInteractiveReqs = dailyBatchesWithRetries + dailyInningsSummaries;
  const totalNonInteractiveTokens = estimatedDailyTokens + estimatedDailySummaryTokens;
  const totalDailyRequestsRequired = totalNonInteractiveReqs + params.interactiveReservedRpd;
  const totalDailyTokensRequired = totalNonInteractiveTokens + params.interactiveReservedTpd;
  const requiredRpm = Math.ceil(totalDailyRequestsRequired / 1_440);
  const requiredTpm = Math.ceil(totalDailyTokensRequired / 1_440);
  const requestCoveragePct = Number(
    Math.min(100, (backgroundRpdCap / Math.max(1, totalNonInteractiveReqs)) * 100).toFixed(1),
  );
  const tokenCoveragePct = Number(
    Math.min(100, (backgroundTpdCap / Math.max(1, totalNonInteractiveTokens)) * 100).toFixed(1),
  );

  return {
    simulatorIntervalMs: params.simulatorIntervalMs,
    batchSize: params.batchSize,
    effectiveBatchSize,
    dailyDeliveries,
    dailyBatches,
    dailyBatchesWithRetries,
    estimatedTokensPerBatch,
    estimatedDailyTokens,
    dailyInningsSummaries,
    estimatedDailySummaryTokens,
    backgroundRpdCap,
    backgroundTpdCap,
    totalNonInteractiveReqs,
    totalNonInteractiveTokens,
    totalDailyRequestsRequired,
    totalDailyTokensRequired,
    requiredRpm,
    requiredTpm,
    requestCoveragePct,
    tokenCoveragePct,
    supportsContinuousCoverage:
      backgroundRpdCap >= totalNonInteractiveReqs && backgroundTpdCap >= totalNonInteractiveTokens,
  };
}

export interface AiBudgetAcquireResult {
  readonly allowed: true;
  readonly reservation: AiBudgetReservation;
}

export interface AiBudgetDeniedResult {
  readonly allowed: false;
  readonly reason:
    | 'COOLDOWN_429'
    | 'CONCURRENCY_LIMIT'
    | 'GLOBAL_RPM_LIMIT'
    | 'GLOBAL_RPD_LIMIT'
    | 'GLOBAL_TPM_LIMIT'
    | 'GLOBAL_TPD_LIMIT'
    | 'FEATURE_RPM_LIMIT';
  readonly retryAfterMs: number;
}

export interface AiBudgetSnapshot {
  provider: AiProviderName;
  activeConcurrent: number;
  maxConcurrent: number;
  requestsLastMinute: number;
  maxRequestsPerMinute: number;
  requestsLastDay: number;
  maxRequestsPerDay: number;
  tokensLastMinute: number;
  maxTokensPerMinute: number;
  tokensLastDay: number;
  maxTokensPerDay: number;
  cooldownUntilMs: number | null;
}

interface TokenEntry {
  ts: number;
  tokens: number;
}

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const MIN_COOLDOWN_MS = 1_000;
const MAX_COOLDOWN_MS = 15 * 60_000;

/**
 * Shared single-instance AI quota & concurrency manager protecting free-tier and paid
 * provider budgets across chat moderation, background ball commentary, and Ask the Match.
 *
 * Key guarantees:
 * - Reserving a slot is synchronous before any async HTTP call (race-free under Node's event loop).
 * - Background `commentary` respects `interactiveReservedRpm` and `interactiveReservedRpd` so
 *   continuous simulator deliveries never starve interactive moderation or fan questions.
 * - Honors upstream HTTP 429 `Retry-After` via a global provider cooldown preventing retry storms.
 * - Counts attempted calls (including failed calls) against RPM/RPD so error loops can't burn quota.
 * - In-memory state resets on process restart (no schema changes required); distributed quota
 *   enforcement moves to Redis in Phase 12 (G1).
 */
export class AiBudgetManager implements AiQuotaController {
  private activeConcurrent = 0;
  private cooldownUntilMs = 0;
  private readonly minuteRequests: number[] = [];
  private readonly dayRequests: number[] = [];
  private readonly minuteTokens: TokenEntry[] = [];
  private readonly dayTokens: TokenEntry[] = [];
  private readonly featureMinuteRequests: Record<AiFeature, number[]> = {
    moderation: [],
    commentary: [],
    ask: [],
    innings_summary: [],
  };

  constructor(
    private readonly config: AiBudgetConfig,
    private readonly now: () => number = () => Date.now(),
  ) {}

  private prune(currentTime: number): void {
    const minCutoff = currentTime - MINUTE_MS;
    const dayCutoff = currentTime - DAY_MS;

    while (this.minuteRequests.length > 0 && this.minuteRequests[0]! <= minCutoff) {
      this.minuteRequests.shift();
    }
    while (this.dayRequests.length > 0 && this.dayRequests[0]! <= dayCutoff) {
      this.dayRequests.shift();
    }
    while (this.minuteTokens.length > 0 && this.minuteTokens[0]!.ts <= minCutoff) {
      this.minuteTokens.shift();
    }
    while (this.dayTokens.length > 0 && this.dayTokens[0]!.ts <= dayCutoff) {
      this.dayTokens.shift();
    }
    for (const feature of ['moderation', 'commentary', 'ask', 'innings_summary'] as const) {
      const list = this.featureMinuteRequests[feature];
      while (list.length > 0 && list[0]! <= minCutoff) {
        list.shift();
      }
    }
  }

  private currentTokensLastMinute(): number {
    let sum = 0;
    for (const entry of this.minuteTokens) {
      sum += entry.tokens;
    }
    return sum;
  }

  private currentTokensLastDay(): number {
    let sum = 0;
    for (const entry of this.dayTokens) {
      sum += entry.tokens;
    }
    return sum;
  }

  tryAcquire(
    feature: AiFeature,
    estimatedTokens: number,
  ): AiBudgetAcquireResult | AiBudgetDeniedResult {
    const currentTime = this.now();
    this.prune(currentTime);

    if (this.cooldownUntilMs > currentTime) {
      return {
        allowed: false,
        reason: 'COOLDOWN_429',
        retryAfterMs: this.cooldownUntilMs - currentTime,
      };
    }

    // Strict interactive isolation:
    // - BOTH background workloads (`commentary` and `innings_summary`) yield 100% of
    //   interactiveReserved* (RPM, RPD, TPM, TPD, concurrency) so background queues can NEVER
    //   consume capacity strictly protected for Ask the Match and chat moderation.
    // - Strictly enforces `maxConcurrent - interactiveReservedConcurrent` without silent clamping
    //   to 1 (so a promised reservation is NEVER violated). Startup env validation rejects
    //   `interactiveReservedConcurrent >= maxConcurrent` unless explicitly set to 0 (shared mode).
    // - Commentary optionally yields `summaryReservedBackground*` (RPM, RPD, TPM, TPD) so busy
    //   ball queues cannot starve innings summaries inside the shared background pool.
    const isInteractive = feature === 'moderation' || feature === 'ask';
    const isBackground = !isInteractive;
    const isCommentary = feature === 'commentary';

    const effectiveMaxConcurrent = isBackground
      ? Math.max(0, this.config.maxConcurrent - (this.config.interactiveReservedConcurrent ?? 0))
      : this.config.maxConcurrent;
    if (this.activeConcurrent >= effectiveMaxConcurrent) {
      return {
        allowed: false,
        reason: 'CONCURRENCY_LIMIT',
        retryAfterMs: 1_000,
      };
    }

    const extraSummaryRpm = isCommentary ? (this.config.summaryReservedBackgroundRpm ?? 0) : 0;
    const extraSummaryRpd = isCommentary ? (this.config.summaryReservedBackgroundRpd ?? 0) : 0;
    const extraSummaryTpm = isCommentary ? (this.config.summaryReservedBackgroundTpm ?? 0) : 0;
    const extraSummaryTpd = isCommentary ? (this.config.summaryReservedBackgroundTpd ?? 0) : 0;

    const effectiveRpm = isBackground
      ? Math.max(0, this.config.maxRequestsPerMinute - this.config.interactiveReservedRpm - extraSummaryRpm)
      : this.config.maxRequestsPerMinute;
    const effectiveRpd = isBackground
      ? Math.max(0, this.config.maxRequestsPerDay - this.config.interactiveReservedRpd - extraSummaryRpd)
      : this.config.maxRequestsPerDay;

    if (this.minuteRequests.length >= effectiveRpm) {
      const oldest = this.minuteRequests[0] ?? currentTime;
      return {
        allowed: false,
        reason: 'GLOBAL_RPM_LIMIT',
        retryAfterMs: Math.max(1_000, oldest + MINUTE_MS - currentTime),
      };
    }

    if (this.dayRequests.length >= effectiveRpd) {
      const oldest = this.dayRequests[0] ?? currentTime;
      return {
        allowed: false,
        reason: 'GLOBAL_RPD_LIMIT',
        retryAfterMs: Math.max(60_000, oldest + DAY_MS - currentTime),
      };
    }

    const featureCap = this.config.featureMaxRpm?.[feature];
    const featureList = this.featureMinuteRequests[feature];
    if (featureCap !== undefined && featureList.length >= featureCap) {
      const oldest = featureList[0] ?? currentTime;
      return {
        allowed: false,
        reason: 'FEATURE_RPM_LIMIT',
        retryAfterMs: Math.max(1_000, oldest + MINUTE_MS - currentTime),
      };
    }

    const safeEstimate = Math.max(0, Math.round(estimatedTokens));
    const effectiveTpm = isBackground
      ? Math.max(0, this.config.maxTokensPerMinute - (this.config.interactiveReservedTpm ?? 0) - extraSummaryTpm)
      : this.config.maxTokensPerMinute;
    if (safeEstimate > 0 && this.currentTokensLastMinute() + safeEstimate > effectiveTpm) {
      const oldestTokenTs = this.minuteTokens[0]?.ts ?? currentTime;
      return {
        allowed: false,
        reason: 'GLOBAL_TPM_LIMIT',
        retryAfterMs: Math.max(1_000, oldestTokenTs + MINUTE_MS - currentTime),
      };
    }

    const maxTpd = this.config.maxTokensPerDay;
    if (maxTpd !== undefined && safeEstimate > 0) {
      const reservedTpd = isBackground ? (this.config.interactiveReservedTpd ?? 0) + extraSummaryTpd : 0;
      const effectiveTpd = Math.max(0, maxTpd - reservedTpd);
      if (this.currentTokensLastDay() + safeEstimate > effectiveTpd) {
        const oldestDayTokenTs = this.dayTokens[0]?.ts ?? currentTime;
        return {
          allowed: false,
          reason: 'GLOBAL_TPD_LIMIT',
          retryAfterMs: Math.max(60_000, oldestDayTokenTs + DAY_MS - currentTime),
        };
      }
    }

    // Reserve synchronously BEFORE returning so concurrent callers cannot overshoot.
    this.activeConcurrent += 1;
    this.minuteRequests.push(currentTime);
    this.dayRequests.push(currentTime);
    featureList.push(currentTime);
    const tokenEntry: TokenEntry = { ts: currentTime, tokens: safeEstimate };
    const dayTokenEntry: TokenEntry = { ts: currentTime, tokens: safeEstimate };
    if (safeEstimate > 0) {
      this.minuteTokens.push(tokenEntry);
      this.dayTokens.push(dayTokenEntry);
    }

    let released = false;
    return {
      allowed: true,
      reservation: {
        feature,
        estimatedTokens: safeEstimate,
        release: (actualTokens?: number) => {
          if (released) return;
          released = true;
          this.activeConcurrent = Math.max(0, this.activeConcurrent - 1);
          if (typeof actualTokens === 'number' && Number.isFinite(actualTokens) && actualTokens >= 0) {
            const rounded = Math.round(actualTokens);
            tokenEntry.tokens = rounded;
            dayTokenEntry.tokens = rounded;
          }
        },
        settle: async (input: AiReservationSettleInput) => {
          if (released) return;
          released = true;
          this.activeConcurrent = Math.max(0, this.activeConcurrent - 1);
          if (
            typeof input.actualTokens === 'number' &&
            Number.isFinite(input.actualTokens) &&
            input.actualTokens >= 0
          ) {
            const rounded = Math.round(input.actualTokens);
            tokenEntry.tokens = rounded;
            dayTokenEntry.tokens = rounded;
          }
        },
      },
    };
  }

  async tryAcquireAsync(
    feature: AiFeature,
    estimatedTokens: number,
  ): Promise<AiBudgetAcquireResult | AiBudgetDeniedResult> {
    return this.tryAcquire(feature, estimatedTokens);
  }

  async snapshotAsync(): Promise<AiBudgetSnapshot> {
    return this.snapshot();
  }

  /** Records an upstream HTTP 429 cooldown, clamping Retry-After safely. */
  recordProviderRateLimit(retryAfterMs?: number | null): void {
    const raw = typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) ? retryAfterMs : 15_000;
    const clamped = Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, Math.round(raw)));
    const nextUntil = this.now() + clamped;
    if (nextUntil > this.cooldownUntilMs) {
      this.cooldownUntilMs = nextUntil;
    }
  }

  /**
   * Optional startup awareness hook retained strictly for unit-test compatibility.
   * Production servers use `DurableAiBudgetManager` backed by PostgreSQL `ai_usage_events`.
   */
  seedRecentDailyUsage(timestamps: readonly Date[]): void {
    const dayCutoff = this.now() - DAY_MS;
    const valid = timestamps
      .map((d) => d.getTime())
      .filter((ts) => ts > dayCutoff && ts <= this.now())
      .sort((a, b) => a - b);
    this.dayRequests.splice(0, 0, ...valid);
    this.dayRequests.sort((a, b) => a - b);
  }

  snapshot(): AiBudgetSnapshot {
    const currentTime = this.now();
    this.prune(currentTime);
    return {
      provider: this.config.provider,
      activeConcurrent: this.activeConcurrent,
      maxConcurrent: this.config.maxConcurrent,
      requestsLastMinute: this.minuteRequests.length,
      maxRequestsPerMinute: this.config.maxRequestsPerMinute,
      requestsLastDay: this.dayRequests.length,
      maxRequestsPerDay: this.config.maxRequestsPerDay,
      tokensLastMinute: this.currentTokensLastMinute(),
      maxTokensPerMinute: this.config.maxTokensPerMinute,
      tokensLastDay: this.currentTokensLastDay(),
      maxTokensPerDay: this.config.maxTokensPerDay ?? 0,
      cooldownUntilMs: this.cooldownUntilMs > currentTime ? this.cooldownUntilMs : null,
    };
  }
}
