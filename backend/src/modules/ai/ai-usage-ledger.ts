import type { PrismaClient } from '../../generated/prisma/client.js';
import type {
  AiBudgetAcquireResult,
  AiBudgetConfig,
  AiBudgetDeniedResult,
  AiBudgetSnapshot,
  AiFeature,
  AiQuotaController,
  AiReservationSettleInput,
} from './ai-budget.js';

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const MIN_COOLDOWN_MS = 1_000;
const MAX_COOLDOWN_MS = 15 * 60_000;
const DEFAULT_LEASE_MS = 45_000;
const DEFAULT_RETENTION_DAYS = 7;
const DEFAULT_PRUNE_BATCH = 5_000;
const SETTLE_RETRY_DELAYS_MS = [50, 150, 400];

interface AggregateRow {
  active_concurrent: bigint;
  req_1m: bigint;
  req_24h: bigint;
  tokens_1m: bigint;
  tokens_24h: bigint;
  feature_req_1m: bigint;
  cooldown_remaining_ms: number | null;
  oldest_1m_remaining_ms: number | null;
  oldest_24h_remaining_ms: number | null;
  oldest_feature_1m_remaining_ms: number | null;
}

export interface DurableAiBudgetOptions {
  /** Lease duration after which an abandoned RESERVED row transitions conservatively to UNKNOWN. */
  leaseMs?: number;
  /** Number of days to retain terminal usage rows before bounded pruning. */
  retentionDays?: number;
  /** Interval for background bounded retention pruning (0 disables timer). */
  pruneIntervalMs?: number;
}

/**
 * PostgreSQL-backed durable AI quota & concurrency controller (`ai_usage_events`).
 *
 * Guarantees:
 * - Atomic reservation under `pg_advisory_xact_lock(hashtext('ai_budget:' || provider))`
 *   prevents concurrent requests (even across restarts or future replicas) from oversubscribing
 *   RPM, RPD, TPM, TPD, or concurrency caps.
 * - Reservations commit immediately BEFORE any external HTTP call so NO database transaction
 *   or lock is ever held across slow AI provider I/O.
 * - On completion, a separate lightweight UPDATE reconciles actual tokens, outcome, status code,
 *   and HTTP 429 Retry-After cooldown.
 * - Abandoned RESERVED rows whose lease expires are reclaimed atomically as UNKNOWN, freeing
 *   the concurrency slot while conservatively retaining `accounted_tokens = estimated_tokens`.
 * - NEVER stores API keys, prompts, fan chat text, or raw provider response bodies.
 */
export class DurableAiBudgetManager implements AiQuotaController {
  private readonly leaseMs: number;
  private readonly retentionDays: number;
  private readonly pruneTimer: NodeJS.Timeout | null;
  /** Secondary belt-and-suspenders local cooldown if DB settlement fails after an HTTP 429. */
  private localFallbackCooldownUntilMs = 0;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly config: AiBudgetConfig,
    options: DurableAiBudgetOptions = {},
  ) {
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    this.retentionDays = options.retentionDays ?? DEFAULT_RETENTION_DAYS;
    const pruneIntervalMs = options.pruneIntervalMs ?? 3_600_000;
    if (pruneIntervalMs > 0) {
      this.pruneTimer = setInterval(() => {
        void this.pruneExpired().catch((err) => {
          console.warn(
            '[ai-usage] Retention prune failed:',
            err instanceof Error ? err.message : 'Unknown error',
          );
        });
      }, pruneIntervalMs);
      this.pruneTimer.unref();
    } else {
      this.pruneTimer = null;
    }
  }

  close(): void {
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
    }
  }

  /**
   * Transitions expired RESERVED rows to UNKNOWN conservatively (releasing concurrency slots
   * while preserving estimated tokens against RPM/RPD/TPM/TPD).
   */
  async reconcileAbandonedReservations(): Promise<number> {
    const updated = await this.prisma.$executeRaw`
      UPDATE ai_usage_events
      SET outcome = 'UNKNOWN',
          completed_at = clock_timestamp()
      WHERE provider = ${this.config.provider}
        AND outcome = 'RESERVED'
        AND lease_until <= clock_timestamp()
    `;
    return Number(updated);
  }

  /**
   * Deletes expired terminal usage rows in bounded batches so table growth stays flat.
   * Never deletes active RESERVED rows.
   */
  async pruneExpired(retentionDays = this.retentionDays): Promise<number> {
    const safeDays = Math.max(2, Math.floor(retentionDays));
    let totalDeleted = 0;
    for (let i = 0; i < 10; i += 1) {
      const deleted = await this.prisma.$executeRaw`
        DELETE FROM ai_usage_events
        WHERE id IN (
          SELECT id FROM ai_usage_events
          WHERE outcome <> 'RESERVED'
            AND created_at < clock_timestamp() - make_interval(days => ${safeDays}::int)
          ORDER BY created_at ASC
          LIMIT ${DEFAULT_PRUNE_BATCH}
        )
      `;
      const count = Number(deleted);
      totalDeleted += count;
      if (count < DEFAULT_PRUNE_BATCH) break;
    }
    return totalDeleted;
  }

  private async settleEvent(eventId: string, input: AiReservationSettleInput): Promise<void> {
    const hasActual =
      typeof input.actualTokens === 'number' &&
      Number.isFinite(input.actualTokens) &&
      input.actualTokens >= 0;
    const actualTokens = hasActual ? Math.round(input.actualTokens!) : null;
    const statusCode =
      typeof input.statusCode === 'number' &&
      Number.isInteger(input.statusCode) &&
      input.statusCode >= 100 &&
      input.statusCode <= 599
        ? input.statusCode
        : null;
    const retryAfterMs =
      statusCode === 429
        ? Math.min(
            MAX_COOLDOWN_MS,
            Math.max(
              MIN_COOLDOWN_MS,
              Math.round(
                typeof input.retryAfterMs === 'number' && Number.isFinite(input.retryAfterMs)
                  ? input.retryAfterMs
                  : 15_000,
              ),
            ),
          )
        : null;

    // Conservative accounting: if actualTokens is unknown, retain estimated_tokens.
    await this.prisma.$executeRaw`
      UPDATE ai_usage_events
      SET outcome = ${input.outcome}::"AiUsageOutcome",
          actual_tokens = ${actualTokens},
          accounted_tokens = COALESCE(${actualTokens}::int, estimated_tokens),
          status_code = ${statusCode}::smallint,
          retry_after_ms = ${retryAfterMs}::int,
          completed_at = clock_timestamp()
      WHERE id = ${eventId}::uuid
        AND outcome = 'RESERVED'
    `;
  }

  async tryAcquireAsync(
    feature: AiFeature,
    estimatedTokens: number,
    model = 'unknown',
  ): Promise<AiBudgetAcquireResult | AiBudgetDeniedResult> {
    const nowMs = Date.now();
    if (this.localFallbackCooldownUntilMs > nowMs) {
      return {
        allowed: false,
        reason: 'COOLDOWN_429',
        retryAfterMs: Math.max(MIN_COOLDOWN_MS, this.localFallbackCooldownUntilMs - nowMs),
      };
    }

    const safeEstimate = Math.max(0, Math.round(estimatedTokens));
    const safeModel = model.trim().slice(0, 100) || 'unknown';
    const provider = this.config.provider;
    // Strict interactive isolation matching AiBudgetManager:
    // - BOTH background workloads (`commentary` and `innings_summary`) yield 100% of
    //   interactiveReserved* (RPM, RPD, TPM, TPD, concurrency) so background queues can NEVER
    //   consume capacity strictly protected for Ask the Match and chat moderation.
    // - Strictly enforces `maxConcurrent - interactiveReservedConcurrent` without silent clamping
    //   to 1 (so promised interactive reservations are NEVER violated). Startup env validation
    //   rejects `interactiveReservedConcurrent >= maxConcurrent` unless explicitly set to 0.
    // - Commentary optionally yields `summaryReservedBackground*` (RPM, RPD, TPM, TPD) so ball
    //   queues cannot starve innings summaries inside the shared background pool.
    const isBackground = feature === 'commentary' || feature === 'innings_summary';
    const isCommentary = feature === 'commentary';
    const effectiveMaxConcurrent = isBackground
      ? Math.max(0, this.config.maxConcurrent - (this.config.interactiveReservedConcurrent ?? 0))
      : this.config.maxConcurrent;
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
    const effectiveTpm = isBackground
      ? Math.max(0, this.config.maxTokensPerMinute - (this.config.interactiveReservedTpm ?? 0) - extraSummaryTpm)
      : this.config.maxTokensPerMinute;
    const maxTpd = this.config.maxTokensPerDay;
    const effectiveTpd =
      maxTpd !== undefined
        ? Math.max(0, maxTpd - (isBackground ? (this.config.interactiveReservedTpd ?? 0) + extraSummaryTpd : 0))
        : null;
    const featureCap = this.config.featureMaxRpm?.[feature];
    const leaseSec = Math.max(5, Math.ceil(this.leaseMs / 1000));

    const outcome = await this.prisma.$transaction(
      async (tx) => {
        // Provider-scoped advisory transaction lock serializes concurrent reservations atomically.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`ai_budget:${provider}`}))`;

        // Reclaim expired reservations conservatively as UNKNOWN before checking concurrency.
        await tx.$executeRaw`
          UPDATE ai_usage_events
          SET outcome = 'UNKNOWN',
              completed_at = clock_timestamp()
          WHERE provider = ${provider}
            AND outcome = 'RESERVED'
            AND lease_until <= clock_timestamp()
        `;

        const rows = await tx.$queryRaw<AggregateRow[]>`
          WITH now_ref AS (SELECT clock_timestamp() AS ts),
          recent AS (
            SELECT feature, outcome, accounted_tokens, status_code, retry_after_ms, created_at, lease_until
            FROM ai_usage_events, now_ref
            WHERE provider = ${provider}
              AND created_at > now_ref.ts - interval '24 hours'
          )
          SELECT
            COUNT(*) FILTER (WHERE r.outcome = 'RESERVED' AND r.lease_until > n.ts) AS active_concurrent,
            COUNT(*) FILTER (WHERE r.created_at > n.ts - interval '1 minute') AS req_1m,
            COUNT(*) AS req_24h,
            COALESCE(SUM(r.accounted_tokens) FILTER (WHERE r.created_at > n.ts - interval '1 minute'), 0)::bigint AS tokens_1m,
            COALESCE(SUM(r.accounted_tokens), 0)::bigint AS tokens_24h,
            COUNT(*) FILTER (WHERE r.created_at > n.ts - interval '1 minute' AND r.feature = ${feature}::"AiUsageFeature") AS feature_req_1m,
            MAX(
              EXTRACT(EPOCH FROM (
                r.created_at + make_interval(secs => r.retry_after_ms / 1000.0) - n.ts
              )) * 1000
            ) FILTER (WHERE r.status_code = 429 AND r.retry_after_ms IS NOT NULL)::float8 AS cooldown_remaining_ms,
            MIN(
              EXTRACT(EPOCH FROM (r.created_at + interval '1 minute' - n.ts)) * 1000
            ) FILTER (WHERE r.created_at > n.ts - interval '1 minute')::float8 AS oldest_1m_remaining_ms,
            MIN(
              EXTRACT(EPOCH FROM (r.created_at + interval '24 hours' - n.ts)) * 1000
            )::float8 AS oldest_24h_remaining_ms,
            MIN(
              EXTRACT(EPOCH FROM (r.created_at + interval '1 minute' - n.ts)) * 1000
            ) FILTER (WHERE r.created_at > n.ts - interval '1 minute' AND r.feature = ${feature}::"AiUsageFeature")::float8 AS oldest_feature_1m_remaining_ms
          FROM now_ref n
          LEFT JOIN recent r ON TRUE
          GROUP BY n.ts
        `;

        const agg = rows[0]!;
        if (agg.cooldown_remaining_ms !== null && agg.cooldown_remaining_ms > 0) {
          return {
            allowed: false as const,
            reason: 'COOLDOWN_429' as const,
            retryAfterMs: Math.max(MIN_COOLDOWN_MS, Math.ceil(agg.cooldown_remaining_ms)),
          };
        }

        if (Number(agg.active_concurrent) >= effectiveMaxConcurrent) {
          return {
            allowed: false as const,
            reason: 'CONCURRENCY_LIMIT' as const,
            retryAfterMs: 1_000,
          };
        }

        if (Number(agg.req_1m) >= effectiveRpm) {
          return {
            allowed: false as const,
            reason: 'GLOBAL_RPM_LIMIT' as const,
            retryAfterMs: Math.max(1_000, Math.ceil(agg.oldest_1m_remaining_ms ?? MINUTE_MS)),
          };
        }

        if (Number(agg.req_24h) >= effectiveRpd) {
          return {
            allowed: false as const,
            reason: 'GLOBAL_RPD_LIMIT' as const,
            retryAfterMs: Math.max(60_000, Math.ceil(agg.oldest_24h_remaining_ms ?? DAY_MS)),
          };
        }

        if (featureCap !== undefined && Number(agg.feature_req_1m) >= featureCap) {
          return {
            allowed: false as const,
            reason: 'FEATURE_RPM_LIMIT' as const,
            retryAfterMs: Math.max(
              1_000,
              Math.ceil(agg.oldest_feature_1m_remaining_ms ?? MINUTE_MS),
            ),
          };
        }

        if (safeEstimate > 0 && Number(agg.tokens_1m) + safeEstimate > effectiveTpm) {
          return {
            allowed: false as const,
            reason: 'GLOBAL_TPM_LIMIT' as const,
            retryAfterMs: Math.max(1_000, Math.ceil(agg.oldest_1m_remaining_ms ?? MINUTE_MS)),
          };
        }

        if (
          effectiveTpd !== null &&
          safeEstimate > 0 &&
          Number(agg.tokens_24h) + safeEstimate > effectiveTpd
        ) {
          return {
            allowed: false as const,
            reason: 'GLOBAL_TPD_LIMIT' as const,
            retryAfterMs: Math.max(60_000, Math.ceil(agg.oldest_24h_remaining_ms ?? DAY_MS)),
          };
        }

        const inserted = await tx.$queryRaw<Array<{ id: string }>>`
          INSERT INTO ai_usage_events (
            provider,
            feature,
            model,
            outcome,
            estimated_tokens,
            accounted_tokens,
            lease_until
          )
          VALUES (
            ${provider},
            ${feature}::"AiUsageFeature",
            ${safeModel},
            'RESERVED',
            ${safeEstimate},
            ${safeEstimate},
            clock_timestamp() + make_interval(secs => ${leaseSec}::int)
          )
          RETURNING id
        `;

        return {
          allowed: true as const,
          eventId: inserted[0]!.id,
        };
      },
      { maxWait: 5_000, timeout: 10_000 },
    );

    if (!outcome.allowed) return outcome;

    let settled = false;
    const settleOnce = async (input: AiReservationSettleInput): Promise<void> => {
      if (settled) return;
      settled = true;
      // Record local fallback cooldown synchronously on HTTP 429 BEFORE attempting DB writes
      // so transient DB blips cannot cause immediate retry storms on this process.
      if (input.statusCode === 429) {
        this.recordProviderRateLimit(input.retryAfterMs);
      }
      // Retry transient DB settlement errors WITHOUT ever repeating the external AI request
      // or inserting a duplicate ai_usage_events row (UPDATE is strictly idempotent by eventId).
      for (let attempt = 0; attempt <= SETTLE_RETRY_DELAYS_MS.length; attempt += 1) {
        try {
          await this.settleEvent(outcome.eventId, input);
          return;
        } catch (err) {
          if (attempt < SETTLE_RETRY_DELAYS_MS.length) {
            await new Promise((r) => setTimeout(r, SETTLE_RETRY_DELAYS_MS[attempt]!));
            continue;
          }
          // Conservative fallback: row remains RESERVED until lease expires, then converts to UNKNOWN.
          console.warn(
            `[ai-usage] Failed to settle reservation after ${attempt + 1} attempts:`,
            err instanceof Error ? err.message : 'Unknown error',
          );
        }
      }
    };

    return {
      allowed: true,
      reservation: {
        feature,
        estimatedTokens: safeEstimate,
        eventId: outcome.eventId,
        release: (actualTokens?: number) => {
          void settleOnce({ outcome: 'SUCCEEDED', actualTokens });
        },
        settle: settleOnce,
      },
    };
  }

  /**
   * Secondary in-process cooldown safeguard for transient DB failures during HTTP 429 settlement.
   * Primary cross-instance cooldowns are persisted durably in `ai_usage_events`.
   */
  recordProviderRateLimit(retryAfterMs?: number | null): void {
    const raw =
      typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) ? retryAfterMs : 15_000;
    const clamped = Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, Math.round(raw)));
    const nextUntil = Date.now() + clamped;
    if (nextUntil > this.localFallbackCooldownUntilMs) {
      this.localFallbackCooldownUntilMs = nextUntil;
    }
  }

  async snapshotAsync(): Promise<AiBudgetSnapshot> {
    const provider = this.config.provider;
    const rows = await this.prisma.$queryRaw<AggregateRow[]>`
      WITH now_ref AS (SELECT clock_timestamp() AS ts),
      recent AS (
        SELECT outcome, accounted_tokens, status_code, retry_after_ms, created_at, lease_until
        FROM ai_usage_events, now_ref
        WHERE provider = ${provider}
          AND created_at > now_ref.ts - interval '24 hours'
      )
      SELECT
        COUNT(*) FILTER (WHERE r.outcome = 'RESERVED' AND r.lease_until > n.ts) AS active_concurrent,
        COUNT(*) FILTER (WHERE r.created_at > n.ts - interval '1 minute') AS req_1m,
        COUNT(*) AS req_24h,
        COALESCE(SUM(r.accounted_tokens) FILTER (WHERE r.created_at > n.ts - interval '1 minute'), 0)::bigint AS tokens_1m,
        COALESCE(SUM(r.accounted_tokens), 0)::bigint AS tokens_24h,
        0::bigint AS feature_req_1m,
        MAX(
          EXTRACT(EPOCH FROM (
            r.created_at + make_interval(secs => r.retry_after_ms / 1000.0) - n.ts
          )) * 1000
        ) FILTER (WHERE r.status_code = 429 AND r.retry_after_ms IS NOT NULL)::float8 AS cooldown_remaining_ms,
        NULL::float8 AS oldest_1m_remaining_ms,
        NULL::float8 AS oldest_24h_remaining_ms,
        NULL::float8 AS oldest_feature_1m_remaining_ms
      FROM now_ref n
      LEFT JOIN recent r ON TRUE
      GROUP BY n.ts
    `;
    const agg = rows[0]!;
    const cooldownMs = agg.cooldown_remaining_ms;
    return {
      provider,
      activeConcurrent: Number(agg.active_concurrent),
      maxConcurrent: this.config.maxConcurrent,
      requestsLastMinute: Number(agg.req_1m),
      maxRequestsPerMinute: this.config.maxRequestsPerMinute,
      requestsLastDay: Number(agg.req_24h),
      maxRequestsPerDay: this.config.maxRequestsPerDay,
      tokensLastMinute: Number(agg.tokens_1m),
      maxTokensPerMinute: this.config.maxTokensPerMinute,
      tokensLastDay: Number(agg.tokens_24h),
      maxTokensPerDay: this.config.maxTokensPerDay ?? 0,
      cooldownUntilMs: cooldownMs && cooldownMs > 0 ? Date.now() + Math.ceil(cooldownMs) : null,
    };
  }
}
