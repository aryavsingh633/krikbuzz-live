import {
  AiProviderError,
  CALIBRATED_SUMMARY_ESTIMATED_TOKENS,
  type AiClient,
  type AiQuotaController,
  type AiReservationSettleInput,
} from '../ai/index.js';
import type {
  InningsSummaryContext,
  InningsSummaryHighlight,
} from './innings-summary.types.js';
import { parseAndValidateInningsSummary } from './innings-summary.validation.js';

const INNINGS_SUMMARY_SYSTEM_PROMPT = [
  'You are a factual cricket innings analyst.',
  'Generate EXACTLY THREE concise, distinct highlights for the completed innings inside <facts>...</facts>.',
  'Each highlight MUST reference a UNIQUE factId from the supplied allowlisted facts list and use distinct categories whenever possible.',
  'Every number, score, over, player name, and team code in a highlight MUST come strictly from THAT SINGLE referenced factId object.',
  'NEVER mention a player name unless it appears in that exact fact object\'s `players` array (never name players inside BEST_OVER, INNINGS_TOTAL, CHASE_OUTCOME, BOUNDARIES, or EXTRAS).',
  'NEVER combine stats from two facts inside one highlight. Prefer keeping target/result mentions strictly in CHASE_OUTCOME, not INNINGS_TOTAL.',
  'Use plain, neutral factual language ONLY. NEVER use shot types, fielding positions, bowling speeds, weather, crowds, or evaluative clichés including: turning point, game-changing, match-winning, dominant victory, clinical win, partnership, stand of, record, historic, history, masterclass, unstoppable, brilliant spell, legendary, hat-trick, fifer, or five-for.',
  'For innings 1, never mention a target, chase, or match result.',
  'Keep title short (3-65 chars) and description concise (15-220 chars).',
  'Return ONLY JSON matching: {"highlights":[{"factId":"<id>","title":"<short title>","description":"<grounded description>"}]}.',
].join('\n');

const INNINGS_SUMMARY_JSON_SCHEMA = {
  type: 'json_schema' as const,
  json_schema: {
    name: 'innings_summary_highlights',
    strict: true,
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['highlights'],
      properties: {
        highlights: {
          type: 'array',
          minItems: 3,
          maxItems: 3,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['factId', 'title', 'description'],
            properties: {
              factId: { type: 'string' },
              title: { type: 'string' },
              description: { type: 'string' },
            },
          },
        },
      },
    },
  },
};

export type InningsSummaryGenerationResult =
  | {
      readonly ok: true;
      readonly highlights: readonly InningsSummaryHighlight[];
      readonly provider: string;
      readonly model: string;
    }
  | {
      readonly ok: false;
      readonly errorCode: string;
      readonly permanent: boolean;
      readonly retryAfterMs: number | null;
    };

export interface InningsSummaryService {
  generateSummary(
    context: InningsSummaryContext,
    options?: { previousValidationError?: string | null },
  ): Promise<InningsSummaryGenerationResult>;
}

export interface CreateInningsSummaryServiceOptions {
  client: AiClient;
  model: string;
  timeoutMs: number;
  budget?: AiQuotaController;
}

/**
 * Generates and strictly validates 3 grounded innings highlights outside any DB transaction.
 * Reserves shared durable quota under feature `innings_summary`.
 */
export function createInningsSummaryService(
  options: CreateInningsSummaryServiceOptions,
): InningsSummaryService {
  const { client, model, timeoutMs, budget } = options;

  return {
    async generateSummary(context, options): Promise<InningsSummaryGenerationResult> {
      const estimatedTokens = CALIBRATED_SUMMARY_ESTIMATED_TOKENS;
      const reservation = budget
        ? await budget.tryAcquireAsync('innings_summary', estimatedTokens, model)
        : null;
      if (reservation && !reservation.allowed) {
        return {
          ok: false,
          errorCode: `BUDGET_${reservation.reason}`,
          permanent: false,
          retryAfterMs: reservation.retryAfterMs,
        };
      }

      const compactFacts = {
        cycleNumber: context.snapshot.cycleNumber,
        inningsNumber: context.snapshot.inningsNumber,
        battingTeam: context.snapshot.battingTeam.code,
        bowlingTeam: context.snapshot.bowlingTeam.code,
        allowlistedFacts: context.allowlistedFacts.map((f) => ({
          factId: f.factId,
          category: f.category,
          factLine: f.factLine,
          players: f.playerNames,
        })),
      };

      const retryHint =
        options?.previousValidationError &&
        options.previousValidationError.startsWith('VALIDATION_')
          ? `\nPrevious output was rejected for: ${options.previousValidationError.slice(0, 140)}. Fix that issue strictly using plain factual wording.`
          : '';

      let settlement: AiReservationSettleInput = { outcome: 'UNKNOWN' };
      try {
        const result = await client.completeChat({
          model,
          messages: [
            { role: 'system', content: INNINGS_SUMMARY_SYSTEM_PROMPT },
            { role: 'user', content: `<facts>${JSON.stringify(compactFacts)}</facts>${retryHint}` },
          ],
          temperature: 0.2,
          // Headroom accommodates reasoning tokens + 3 structured highlight objects cleanly.
          maxTokens: 1_200,
          timeoutMs,
          responseFormat: INNINGS_SUMMARY_JSON_SCHEMA,
        });
        settlement = {
          outcome: 'SUCCEEDED',
          actualTokens: result.totalTokens,
          statusCode: 200,
        };

        const validated = parseAndValidateInningsSummary(result.content, context);
        if (!validated.valid) {
          return {
            ok: false,
            errorCode: `VALIDATION_${validated.reason ?? 'INVALID_SUMMARY'}`,
            permanent: false,
            retryAfterMs: null,
          };
        }

        return {
          ok: true,
          highlights: validated.highlights,
          provider: client.provider,
          model: result.model,
        };
      } catch (err) {
        if (err instanceof AiProviderError) {
          const isUnknown = err.code === 'AI_TIMEOUT' || err.code === 'AI_NETWORK_ERROR';
          settlement = {
            outcome: isUnknown ? 'UNKNOWN' : 'FAILED',
            statusCode: err.statusCode,
            retryAfterMs: err.retryAfterMs,
          };
          if (err.code === 'AI_RATE_LIMITED') {
            budget?.recordProviderRateLimit(err.retryAfterMs);
          }
          const permanent =
            err.code === 'AI_NOT_CONFIGURED' ||
            err.code === 'AI_UNSUPPORTED_FORMAT' ||
            err.statusCode === 401 ||
            err.statusCode === 403;
          console.warn(
            `[innings-summary] provider=${err.provider ?? client.provider} model=${model || 'MISSING'} code=${err.code} status=${err.statusCode ?? 'none'} detail=${err.safeDetail ?? 'none'}`,
          );
          return {
            ok: false,
            errorCode: err.code,
            permanent,
            retryAfterMs: err.retryAfterMs,
          };
        }
        console.warn(
          `[innings-summary] provider=${client.provider} model=${model || 'MISSING'} code=UNEXPECTED_ERROR`,
        );
        return {
          ok: false,
          errorCode: 'UNEXPECTED_ERROR',
          permanent: false,
          retryAfterMs: null,
        };
      } finally {
        if (reservation?.allowed) {
          if (reservation.reservation.settle) {
            await reservation.reservation.settle(settlement);
          } else {
            reservation.reservation.release(settlement.actualTokens);
          }
        }
      }
    },
  };
}
