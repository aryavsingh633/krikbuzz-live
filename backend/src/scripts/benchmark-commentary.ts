import { parseEnv } from '../config/env.js';
import { createAiClient, createAiModerationConfig } from '../modules/ai/index.js';
import {
  createCommentaryService,
  type ClaimedCommentaryJob,
} from '../modules/commentary/index.js';

const MAX_BENCHMARK_REQUESTS = 3;

/**
 * Opt-in live AI commentary benchmark for approved model comparisons.
 * Safeguards:
 * - Refuses to execute unless RUN_LIVE_AI_BENCHMARK=true is explicitly set.
 * - Strict request cap (MAX_BENCHMARK_REQUESTS = 3) prevents accidental quota burn.
 * - Never touches PostgreSQL, persisted match data, or prints API keys/headers/raw bodies.
 * - Enforces full factual grounding validation (`parseCommentaryBatchResponse` + `validateCommentaryFacts`).
 * - Reports actual input, output, reasoning, and total tokens when returned by the provider.
 *
 * Usage (ONLY when authorized):
 *   RUN_LIVE_AI_BENCHMARK=true BENCHMARK_MODELS="openai/gpt-oss-20b,llama-3.1-8b-instant" \
 *     npm --workspace=backend exec tsx --env-file-if-exists=.env src/scripts/benchmark-commentary.ts
 */
function buildFixtureBatch(): ClaimedCommentaryJob[] {
  const leaseUntil = new Date(Date.now() + 60_000);
  const base = {
    matchId: 'benchmark',
    ballDeliveryId: '00000000-0000-0000-0000-000000000001',
    cycleNumber: 1,
    inningsNumber: 1,
    battingTeamCode: 'IND',
    bowlingTeamCode: 'AUS',
    batter: 'V. Kohli',
    nonStriker: 'R. Sharma',
    bowler: 'M. Starc',
    otherSquadNames: ['J. Bumrah', 'P. Cummins', 'S. Gill'],
  };
  const payloads = [
    { ...base, seq: 101, overNumber: 5, ballInOver: 1, deliveryIndexInOver: 1, overNotation: '4.1', isLegal: true, battingRuns: 0, extraType: 'NONE' as const, extraRuns: 0, totalRuns: 0, isBoundary: false, isWicket: false, wicketType: null, dismissedPlayer: null, scoreRunsAfter: 38, scoreWicketsAfter: 1, legalBallsAfter: 25, targetRuns: null, eventCode: '0' },
    { ...base, seq: 102, overNumber: 5, ballInOver: 2, deliveryIndexInOver: 2, overNotation: '4.2', isLegal: true, battingRuns: 4, extraType: 'NONE' as const, extraRuns: 0, totalRuns: 4, isBoundary: true, isWicket: false, wicketType: null, dismissedPlayer: null, scoreRunsAfter: 42, scoreWicketsAfter: 1, legalBallsAfter: 26, targetRuns: null, eventCode: '4' },
    { ...base, seq: 103, overNumber: 5, ballInOver: 3, deliveryIndexInOver: 3, overNotation: '4.3', isLegal: false, battingRuns: 0, extraType: 'WIDE' as const, extraRuns: 1, totalRuns: 1, isBoundary: false, isWicket: false, wicketType: null, dismissedPlayer: null, scoreRunsAfter: 43, scoreWicketsAfter: 1, legalBallsAfter: 26, targetRuns: null, eventCode: 'Wd' },
    { ...base, seq: 104, overNumber: 5, ballInOver: 3, deliveryIndexInOver: 4, overNotation: '4.3', isLegal: true, battingRuns: 6, extraType: 'NONE' as const, extraRuns: 0, totalRuns: 6, isBoundary: true, isWicket: false, wicketType: null, dismissedPlayer: null, scoreRunsAfter: 49, scoreWicketsAfter: 1, legalBallsAfter: 27, targetRuns: null, eventCode: '6' },
    { ...base, seq: 105, overNumber: 5, ballInOver: 4, deliveryIndexInOver: 5, overNotation: '4.4', isLegal: true, battingRuns: 0, extraType: 'NONE' as const, extraRuns: 0, totalRuns: 0, isBoundary: false, isWicket: true, wicketType: 'BOWLED', dismissedPlayer: 'V. Kohli', scoreRunsAfter: 49, scoreWicketsAfter: 2, legalBallsAfter: 28, targetRuns: null, eventCode: 'W' },
  ];

  return payloads.map((payload, idx) => ({
    id: `00000000-0000-0000-0000-00000000001${idx}`,
    dedupeKey: `commentary:benchmark:${payload.seq}`,
    payload,
    attempts: 1,
    maxAttempts: 3,
    fencingEpoch: 1n,
    workerId: 'bench-cli',
    leaseUntil,
  }));
}

async function main() {
  if (process.env.RUN_LIVE_AI_BENCHMARK !== 'true') {
    console.log(
      'Skipped: live AI benchmark is opt-in. Set RUN_LIVE_AI_BENCHMARK=true only when authorized.',
    );
    return;
  }

  const env = parseEnv(process.env);
  const aiConfig = createAiModerationConfig(env);
  if (!aiConfig.apiKey) {
    throw new Error(`Missing API key for provider "${aiConfig.provider}"`);
  }

  const defaultModel =
    env.aiProvider === 'groq' ? env.groqCommentaryModel : env.openRouterCommentaryModel;
  const models = (process.env.BENCHMARK_MODELS ?? defaultModel)
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean);
  if (models.length === 0) {
    throw new Error('No benchmark models specified (set BENCHMARK_MODELS or commentary model env)');
  }
  if (models.length > MAX_BENCHMARK_REQUESTS) {
    throw new Error(
      `Benchmark request limit exceeded: requested ${models.length} models (max ${MAX_BENCHMARK_REQUESTS}).`,
    );
  }

  const client = createAiClient(aiConfig);
  const jobs = buildFixtureBatch();
  const results = [];

  for (const model of models) {
    const svc = createCommentaryService({
      client,
      model,
      timeoutMs: env.aiCommentaryTimeoutMs,
    });
    const out = await svc.generateBatch(jobs);
    const compatibilityNote =
      out.batchErrorCode === 'AI_UNSUPPORTED_FORMAT'
        ? 'Model rejected strict json_schema or reasoning_effort parameter (requires compatible model or fallback format before production use).'
        : null;
    results.push({
      provider: aiConfig.provider,
      model,
      batchSize: jobs.length,
      accepted: out.accepted.size,
      rejected: out.rejectedSeqs.size,
      coveragePct: Number(((out.accepted.size / jobs.length) * 100).toFixed(1)),
      inputTokens: out.inputTokens ?? null,
      outputTokens: out.outputTokens ?? null,
      reasoningTokens: out.reasoningTokens ?? null,
      totalTokens: out.totalTokens ?? null,
      tokensPerBall:
        out.totalTokens !== undefined ? Number((out.totalTokens / jobs.length).toFixed(1)) : null,
      generationLatencyMs: out.generationLatencyMs ?? null,
      batchErrorCode: out.batchErrorCode,
      compatibilityNote,
      rejectionReasons: Object.fromEntries(out.rejectedSeqs),
      generatedLines: Object.fromEntries(
        [...out.accepted.entries()].map(([seq, v]) => [seq, v.text]),
      ),
    });
  }

  console.log(JSON.stringify({ maxRequests: MAX_BENCHMARK_REQUESTS, requestsExecuted: models.length, results }, null, 2));
}

main().catch((err) => {
  console.error('[benchmark-commentary] Error:', err instanceof Error ? err.message : err);
  process.exit(1);
});
