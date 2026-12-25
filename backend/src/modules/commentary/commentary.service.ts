import {
  AiProviderError,
  estimateCommentaryBatchTokens,
  isReasoningModelName,
  type AiClient,
  type AiQuotaController,
  type AiReservationSettleInput,
} from '../ai/index.js';
import type { ClaimedCommentaryJob } from './commentary.types.js';
import {
  parseCommentaryBatchResponse,
  validateCommentaryFacts,
} from './commentary.validation.js';

// Compact system prompt (~290 chars vs legacy 626 chars -> ~54% fewer system prompt tokens).
// Keys in <d>: s=seq, i=innings(if 2), o=over, bt=battingTeam, bw=bowlingTeam, b=batter, bl=bowler,
// r=batRuns, x=extraType, xr=extraRuns, tr=totalRuns, bd=boundary, w=wicketType, dp=dismissed,
// sc=scoreAfter, tg=target, il=0(illegal).
const COMMENTARY_SYSTEM_PROMPT = [
  'Cricket live-feed commentator: write 1 factual line (8-20 words) per ball in <d>.',
  'Use only that ball object; never invent shots, fielders, speeds, weather, crowds, or extra players.',
  'Match runs, extras, wickets, batter, bowler, score exactly.',
  'Keys: s=seq,o=over,bt/bw=teams,b=batter,bl=bowler,r=batRuns,x=extra,xr=exRuns,tr=total,bd=4/6,w=wicket,dp=out,sc=score,tg=target,il=0(illegal).',
  'Return JSON only: {"c":[{"s":int,"t":"line"}]}.',
].join('\n');

const COMMENTARY_JSON_SCHEMA = {
  type: 'json_schema' as const,
  json_schema: {
    name: 'ball_commentary_batch',
    strict: true,
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['c'],
      properties: {
        c: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['s', 't'],
            properties: {
              s: { type: 'integer' },
              t: { type: 'string' },
            },
          },
        },
      },
    },
  },
};

/**
 * Builds the minimal immutable per-ball JSON object sent to the LLM, omitting default/constant
 * fields (`extraType='NONE'`, `extraRuns=0`, `isLegal=true`, `innings=1`, `target=null`).
 * The full `CommentaryJobPayload` remains intact in `ai_jobs.payload` for strict validation.
 */
export function buildCompactCommentaryInput(payload: ClaimedCommentaryJob['payload']): Record<string, string | number> {
  const obj: Record<string, string | number> = {
    s: payload.seq,
    o: payload.overNotation,
    bt: payload.battingTeamCode,
    bw: payload.bowlingTeamCode,
    b: payload.batter,
    bl: payload.bowler,
    r: payload.battingRuns,
    sc: `${payload.scoreRunsAfter}/${payload.scoreWicketsAfter}`,
  };
  if (payload.inningsNumber !== 1) obj.i = payload.inningsNumber;
  if (!payload.isLegal) obj.il = 0;
  if (payload.extraType !== 'NONE') obj.x = payload.extraType;
  if (payload.extraRuns > 0) obj.xr = payload.extraRuns;
  if (payload.totalRuns !== payload.battingRuns) obj.tr = payload.totalRuns;
  if (payload.isBoundary) obj.bd = 1;
  if (payload.isWicket && payload.wicketType) {
    obj.w = payload.wicketType;
    if (payload.dismissedPlayer && payload.dismissedPlayer !== payload.batter) {
      obj.dp = payload.dismissedPlayer;
    }
  }
  if (payload.targetRuns !== null) obj.tg = payload.targetRuns;
  return obj;
}

export interface CommentaryBatchResult {
  /** Validated grounded commentary keyed by ball seq. */
  accepted: Map<number, { text: string; model: string }>;
  /** Seqs missing, malformed, or failing factual grounding validation. */
  rejectedSeqs: Map<number, string>;
  /** Set when the entire batch failed before producing items. */
  batchErrorCode: string | null;
  permanent: boolean;
  retryAfterMs: number | null;
  /** Actual provider-reported token usage breakdown (when available). */
  totalTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  /** Duration of the external AI request in ms. */
  generationLatencyMs?: number;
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
 * Accounts for compact prompt sizes and optional reasoning tokens (`openai/gpt-oss-*`).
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

      const isReasoning = isReasoningModelName(model);
      const estimatedTokens = estimateCommentaryBatchTokens(jobs.length, {
        model,
        compact: true,
        isReasoningModel: isReasoning,
      });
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

      const compactFacts = jobs.map(({ payload }) => buildCompactCommentaryInput(payload));
      const maxTokens = isReasoning
        ? Math.min(4_096, 350 + jobs.length * 220)
        : Math.min(2_048, 80 + jobs.length * 55);

      let settlement: AiReservationSettleInput = { outcome: 'UNKNOWN' };
      const callStartMs = Date.now();
      try {
        const result = await client.completeChat({
          model,
          messages: [
            { role: 'system', content: COMMENTARY_SYSTEM_PROMPT },
            { role: 'user', content: `<d>${JSON.stringify(compactFacts)}</d>` },
          ],
          temperature: 0.2,
          maxTokens,
          timeoutMs,
          responseFormat: COMMENTARY_JSON_SCHEMA,
        });
        const generationLatencyMs = Date.now() - callStartMs;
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
          totalTokens: result.totalTokens,
          inputTokens: result.inputTokens,
          outputTokens: result.outputTokens,
          reasoningTokens: result.reasoningTokens,
          generationLatencyMs,
        };
      } catch (err) {
        const generationLatencyMs = Date.now() - callStartMs;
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
            generationLatencyMs,
          };
        }

        console.warn(`[commentary] provider=${client.provider} model=${model || 'MISSING'} code=UNEXPECTED_ERROR`);
        return {
          accepted: new Map(),
          rejectedSeqs: new Map(),
          batchErrorCode: 'UNEXPECTED_ERROR',
          permanent: false,
          retryAfterMs: null,
          generationLatencyMs,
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
