import {
  AiProviderError,
  type AiClient,
  type AiQuotaController,
  type AiReservationSettleInput,
} from '../ai/index.js';
import type { ClaimedCommentaryJob } from './commentary.types.js';
import {
  parseCommentaryBatchResponse,
  validateCommentaryFacts,
} from './commentary.validation.js';

const COMMENTARY_SYSTEM_PROMPT = [
  'You are a concise, factual cricket live-feed commentator.',
  'Generate EXACTLY ONE short commentary sentence (10-25 words) for each delivery object inside <deliveries>...</deliveries>.',
  'Use ONLY the verified facts provided for that specific delivery.',
  'NEVER invent shot directions, fielding positions (covers, mid-off, fine leg, slip, etc.), bowling speed, weather, crowd reactions, or unrecorded details.',
  'Match runs, extras, wickets, batter, bowler, and scoreAfter EXACTLY.',
  'Do NOT mention any player who is not in that delivery object.',
  'Return ONLY JSON matching: {"commentaries":[{"seq":<integer>,"text":"<short grounded line>"}]}.',
].join('\n');

const COMMENTARY_JSON_SCHEMA = {
  type: 'json_schema' as const,
  json_schema: {
    name: 'ball_commentary_batch',
    strict: true,
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['commentaries'],
      properties: {
        commentaries: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['seq', 'text'],
            properties: {
              seq: { type: 'integer' },
              text: { type: 'string' },
            },
          },
        },
      },
    },
  },
};

export interface CommentaryBatchResult {
  /** Validated grounded commentary keyed by ball seq. */
  accepted: Map<number, { text: string; model: string }>;
  /** Seqs missing, malformed, or failing factual grounding validation. */
  rejectedSeqs: Map<number, string>;
  /** Set when the entire batch failed before producing items. */
  batchErrorCode: string | null;
  permanent: boolean;
  retryAfterMs: number | null;
}

export interface CommentaryService {
  generateBatch(jobs: readonly ClaimedCommentaryJob[]): Promise<CommentaryBatchResult>;
}

export interface CreateCommentaryServiceOptions {
  client: AiClient;
  model: string;
  timeoutMs: number;
  budget?: AiQuotaController;
}

/**
 * Generates grounded single- or multi-ball AI commentary outside any database transaction.
 * Accounts for reasoning tokens (e.g. Groq openai/gpt-oss-20b) when computing maxTokens.
 */
export function createCommentaryService(
  options: CreateCommentaryServiceOptions,
): CommentaryService {
  const { client, model, timeoutMs, budget } = options;

  return {
    async generateBatch(jobs): Promise<CommentaryBatchResult> {
      const expectedSeqs = new Set(jobs.map((j) => j.payload.seq));
      if (jobs.length === 0) {
        return {
          accepted: new Map(),
          rejectedSeqs: new Map(),
          batchErrorCode: null,
          permanent: false,
          retryAfterMs: null,
        };
      }

      // Estimate tokens conservatively including low-effort reasoning headroom.
      const estimatedTokens = 280 + jobs.length * 160;
      const reservation = budget
        ? await budget.tryAcquireAsync('commentary', estimatedTokens, model)
        : null;
      if (reservation && !reservation.allowed) {
        return {
          accepted: new Map(),
          rejectedSeqs: new Map(),
          batchErrorCode: `BUDGET_${reservation.reason}`,
          permanent: false,
          retryAfterMs: reservation.retryAfterMs,
        };
      }

      const compactFacts = jobs.map(({ payload }) => ({
        seq: payload.seq,
        cycle: payload.cycleNumber,
        innings: payload.inningsNumber,
        over: payload.overNumber,
        ballInOver: payload.ballInOver,
        overNotation: payload.overNotation,
        isLegal: payload.isLegal,
        battingTeam: payload.battingTeamCode,
        bowlingTeam: payload.bowlingTeamCode,
        batter: payload.batter,
        bowler: payload.bowler,
        battingRuns: payload.battingRuns,
        extraType: payload.extraType,
        extraRuns: payload.extraRuns,
        totalRuns: payload.totalRuns,
        isBoundary: payload.isBoundary,
        isWicket: payload.isWicket,
        wicketType: payload.wicketType,
        dismissedPlayer: payload.dismissedPlayer,
        scoreAfter: `${payload.scoreRunsAfter}/${payload.scoreWicketsAfter}`,
        targetRuns: payload.targetRuns,
      }));

      let settlement: AiReservationSettleInput = { outcome: 'UNKNOWN' };
      try {
        const result = await client.completeChat({
          model,
          messages: [
            { role: 'system', content: COMMENTARY_SYSTEM_PROMPT },
            { role: 'user', content: `<deliveries>${JSON.stringify(compactFacts)}</deliveries>` },
          ],
          temperature: 0.2,
          // Accommodates both low-effort reasoning tokens (e.g. Groq openai/gpt-oss-20b)
          // and full multi-ball structured JSON output without mid-JSON truncation.
          maxTokens: Math.min(2_048, 350 + jobs.length * 220),
          timeoutMs,
          responseFormat: COMMENTARY_JSON_SCHEMA,
        });
        settlement = {
          outcome: 'SUCCEEDED',
          actualTokens: result.totalTokens,
          statusCode: 200,
        };

        const parsed = parseCommentaryBatchResponse(result.content, expectedSeqs, client.provider);
        const accepted = new Map<number, { text: string; model: string }>();
        const rejectedSeqs = new Map<number, string>();

        for (const job of jobs) {
          const text = parsed.accepted.get(job.payload.seq);
          if (!text) {
            rejectedSeqs.set(job.payload.seq, 'MISSING_OR_INVALID_ENTRY');
            continue;
          }
          const factCheck = validateCommentaryFacts(text, job.payload);
          if (!factCheck.valid) {
            rejectedSeqs.set(job.payload.seq, factCheck.reason ?? 'FACT_CHECK_FAILED');
            continue;
          }
          accepted.set(job.payload.seq, { text, model: result.model });
        }

        return {
          accepted,
          rejectedSeqs,
          batchErrorCode: null,
          permanent: false,
          retryAfterMs: null,
        };
      } catch (err) {
        if (err instanceof AiProviderError) {
          const isUnknown =
            err.code === 'AI_TIMEOUT' || err.code === 'AI_NETWORK_ERROR';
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
            `[commentary] provider=${err.provider ?? client.provider} model=${model || 'MISSING'} code=${err.code} status=${err.statusCode ?? 'none'} detail=${err.safeDetail ?? 'none'}`,
          );
          return {
            accepted: new Map(),
            rejectedSeqs: new Map(),
            batchErrorCode: err.code,
            permanent,
            retryAfterMs: err.retryAfterMs,
          };
        }

        console.warn(`[commentary] provider=${client.provider} model=${model || 'MISSING'} code=UNEXPECTED_ERROR`);
        return {
          accepted: new Map(),
          rejectedSeqs: new Map(),
          batchErrorCode: 'UNEXPECTED_ERROR',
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
