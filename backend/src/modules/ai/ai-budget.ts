import type { AiProviderName } from './ai.errors.js';

export type AiFeature = 'moderation' | 'commentary' | 'ask';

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
  readonly interactiveReservedTpd?: number;
  /** Optional per-feature RPM ceilings. */
  readonly featureMaxRpm?: Partial<Record<AiFeature, number>>;
}

export interface AiBudgetReservation {
  readonly feature: AiFeature;
  readonly estimatedTokens: number;
  release(actualTokens?: number): void;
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
export class AiBudgetManager {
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
    for (const feature of ['moderation', 'commentary', 'ask'] as const) {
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

    if (this.activeConcurrent >= this.config.maxConcurrent) {
      return {
        allowed: false,
        reason: 'CONCURRENCY_LIMIT',
        retryAfterMs: 1_000,
      };
    }

    const isBackground = feature === 'commentary';
    const effectiveRpm = isBackground
      ? Math.max(0, this.config.maxRequestsPerMinute - this.config.interactiveReservedRpm)
      : this.config.maxRequestsPerMinute;
    const effectiveRpd = isBackground
      ? Math.max(0, this.config.maxRequestsPerDay - this.config.interactiveReservedRpd)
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
    if (
      safeEstimate > 0 &&
      this.currentTokensLastMinute() + safeEstimate > this.config.maxTokensPerMinute
    ) {
      const oldestTokenTs = this.minuteTokens[0]?.ts ?? currentTime;
      return {
        allowed: false,
        reason: 'GLOBAL_TPM_LIMIT',
        retryAfterMs: Math.max(1_000, oldestTokenTs + MINUTE_MS - currentTime),
      };
    }

    const maxTpd = this.config.maxTokensPerDay;
    if (maxTpd !== undefined && safeEstimate > 0) {
      const reservedTpd = isBackground ? (this.config.interactiveReservedTpd ?? 0) : 0;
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
      },
    };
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
   * Optional startup awareness hook: seeds historical dayRequest timestamps from recent
   * `ai_commentary` rows so restarting the backend does not silently reset daily commentary spend.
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
