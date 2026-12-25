import { describe, expect, it } from 'vitest';
import {
  assessCommentaryCapacity,
  computeEffectiveBatchSize,
  estimateCommentaryBatchTokens,
} from '../modules/ai/index.js';
import {
  buildCompactCommentaryInput,
  computeQuotaDeferralBackoffMs,
  computeRetryBackoffMs,
  createCommentaryService,
  isRecoverableQuotaErrorCode,
  parseCommentaryBatchResponse,
  shouldFlushCommentaryBatch,
  validateCommentaryFacts,
  type ClaimedCommentaryJob,
  type CommentaryJobPayload,
} from '../modules/commentary/index.js';

function makePayload(overrides: Partial<CommentaryJobPayload> = {}): CommentaryJobPayload {
  return {
    matchId: 'demo',
    ballDeliveryId: '00000000-0000-0000-0000-000000000001',
    seq: 42,
    cycleNumber: 1,
    inningsNumber: 1,
    overNumber: 4,
    ballInOver: 3,
    deliveryIndexInOver: 3,
    overNotation: '3.3',
    isLegal: true,
    battingTeamCode: 'IND',
    bowlingTeamCode: 'AUS',
    batter: 'V. Kohli',
    nonStriker: 'R. Sharma',
    bowler: 'M. Starc',
    battingRuns: 4,
    extraType: 'NONE',
    extraRuns: 0,
    totalRuns: 4,
    isBoundary: true,
    isWicket: false,
    wicketType: null,
    dismissedPlayer: null,
    scoreRunsAfter: 34,
    scoreWicketsAfter: 1,
    legalBallsAfter: 21,
    targetRuns: null,
    eventCode: '4',
    otherSquadNames: ['J. Bumrah', 'P. Cummins', 'S. Gill'],
    ...overrides,
  };
}

describe('commentary batch parsing & factual grounding validator', () => {
  it('parses valid multi-ball batches and drops unknown or duplicate sequence entries', () => {
    const raw = JSON.stringify({
      commentaries: [
        { seq: 10, text: 'Kohli picks up a boundary off Starc, score moves to 34/1.' },
        { seq: 99, text: 'Unknown ball sequence must be ignored.' },
        { seq: 11, text: 'First duplicate entry for 11.' },
        { seq: 11, text: 'Second duplicate entry for 11.' },
        { seq: 12, text: 'Ok' }, // too short (<3 chars)
      ],
    });
    const parsed = parseCommentaryBatchResponse(raw, new Set([10, 11, 12, 13]));
    expect([...parsed.accepted.keys()]).toEqual([10]);
    expect([...parsed.invalidSeqs].sort()).toEqual([11, 12, 13]);
  });

  it('accepts strictly grounded delivery commentary', () => {
    const payload = makePayload();
    expect(
      validateCommentaryFacts(
        'V. Kohli scores four off M. Starc to take IND to 34/1.',
        payload,
      ),
    ).toEqual({ valid: true, reason: null });
  });

  it('rejects false wicket, false six/four/boundary, unverified numbers, wrong players, and fabricated details', () => {
    const fourBall = makePayload({ battingRuns: 4, isBoundary: true, isWicket: false });
    expect(validateCommentaryFacts('Massive six by Kohli off Starc!', fourBall).valid).toBe(false);
    expect(validateCommentaryFacts('Wicket! Kohli is bowled by Starc!', fourBall).valid).toBe(false);
    expect(validateCommentaryFacts('Kohli hits four to reach 99/1.', fourBall).valid).toBe(false);
    expect(validateCommentaryFacts('Bumrah hits four off Starc.', fourBall).valid).toBe(false);
    expect(validateCommentaryFacts('Four driven through the covers by Kohli.', fourBall).valid).toBe(false);
    expect(validateCommentaryFacts('Starc bowls 145 km/h and Kohli gets four.', fourBall).valid).toBe(false);
    expect(validateCommentaryFacts('Crowd roars as Kohli scores four.', fourBall).valid).toBe(false);
    expect(validateCommentaryFacts('Four runs despite light rain.', fourBall).valid).toBe(false);

    const singleBall = makePayload({ battingRuns: 1, totalRuns: 1, isBoundary: false, eventCode: '1' });
    expect(validateCommentaryFacts('Boundary for Kohli off Starc!', singleBall).valid).toBe(false);
    expect(validateCommentaryFacts('Four runs for Kohli off Starc.', singleBall).valid).toBe(false);

    const wicketBall = makePayload({
      battingRuns: 0,
      totalRuns: 0,
      isBoundary: false,
      isWicket: true,
      wicketType: 'BOWLED',
      dismissedPlayer: 'V. Kohli',
      eventCode: 'W',
    });
    expect(validateCommentaryFacts('Dot ball, no runs scored by Kohli.', wicketBall).valid).toBe(false);
    expect(validateCommentaryFacts('Wicket! V. Kohli is bowled by M. Starc, IND 34/1.', wicketBall).valid).toBe(true);
  });

  it('computes bounded exponential retry backoff with jitter', () => {
    expect(computeRetryBackoffMs(1, () => 0.5)).toBe(5_000);
    expect(computeRetryBackoffMs(2, () => 0.5)).toBe(15_000);
    expect(computeRetryBackoffMs(3, () => 0.5)).toBe(45_000);
    expect(computeRetryBackoffMs(10, () => 0.5)).toBe(120_000);
  });

  it('batches commentary jobs properly instead of flushing 1 fresh ball before batchWaitMs', () => {
    // 1 fresh ball waiting 800ms -> keep waiting for batchSize=5 or batchWaitMs=2500!
    expect(
      shouldFlushCommentaryBatch({ dueCount: 1, oldestDueAgeMs: 800, expiredProcessingCount: 0 }, 5, 2_500),
    ).toBe(false);
    // 0 due & 0 expired -> do not flush.
    expect(
      shouldFlushCommentaryBatch({ dueCount: 0, oldestDueAgeMs: 0, expiredProcessingCount: 0 }, 5, 2_500),
    ).toBe(false);
    // Reached batchSize -> flush immediately!
    expect(
      shouldFlushCommentaryBatch({ dueCount: 5, oldestDueAgeMs: 100, expiredProcessingCount: 0 }, 5, 2_500),
    ).toBe(true);
    // Oldest waiting job exceeded batchWaitMs -> flush partial batch!
    expect(
      shouldFlushCommentaryBatch({ dueCount: 2, oldestDueAgeMs: 2_600, expiredProcessingCount: 0 }, 5, 2_500),
    ).toBe(true);
    // Expired processing lease -> flush immediately to recover!
    expect(
      shouldFlushCommentaryBatch({ dueCount: 0, oldestDueAgeMs: 0, expiredProcessingCount: 1 }, 5, 2_500),
    ).toBe(true);
  });

  it('allows neutral English words ("covers", "point") while still rejecting fabricated fielding positions', () => {
    const fourBall = makePayload({ battingRuns: 4, isBoundary: true, isWicket: false });
    expect(validateCommentaryFacts('V. Kohli gets four at this point, IND 34/1.', fourBall).valid).toBe(true);
    expect(validateCommentaryFacts('Four runs — that covers the run rate nicely at 34/1.', fourBall).valid).toBe(true);
    expect(validateCommentaryFacts('Four driven through the covers by Kohli.', fourBall).valid).toBe(false);
    expect(validateCommentaryFacts('Four past backward point by Kohli.', fourBall).valid).toBe(false);
    expect(validateCommentaryFacts('Four struck to mid-off by Kohli.', fourBall).valid).toBe(false);
  });

  it('allocates sufficient maxTokens headroom for 5-ball reasoning model batches', async () => {
    let capturedMaxTokens = 0;
    const service = createCommentaryService({
      client: {
        provider: 'groq',
        async completeChat(req) {
          capturedMaxTokens = req.maxTokens ?? 0;
          return {
            provider: 'groq',
            model: 'openai/gpt-oss-20b',
            content: JSON.stringify({
              commentaries: [1, 2, 3, 4, 5].map((seq) => ({
                seq,
                text: `V. Kohli scores four off M. Starc, IND 34/1.`,
              })),
            }),
          };
        },
      },
      model: 'openai/gpt-oss-20b',
      timeoutMs: 15_000,
    });
    const jobs: ClaimedCommentaryJob[] = [1, 2, 3, 4, 5].map((seq) => ({
      id: `00000000-0000-0000-0000-00000000000${seq}`,
      dedupeKey: `commentary:demo:${seq}`,
      payload: makePayload({ seq }),
      attempts: 1,
      maxAttempts: 3,
      fencingEpoch: 1n,
      workerId: 'w1',
      leaseUntil: new Date(Date.now() + 60_000),
    }));
    const result = await service.generateBatch(jobs);
    expect(capturedMaxTokens).toBe(1_450);
    expect(result.accepted.size).toBe(5);
  });

  it('rejects contextually swapped numbers, wrong score pairs, wrong overs, wrong innings, fake extras & unrecorded delivery claims', () => {
    const fourBall = makePayload({
      inningsNumber: 1,
      overNotation: '3.3',
      battingRuns: 4,
      totalRuns: 4,
      extraType: 'NONE',
      extraRuns: 0,
      scoreRunsAfter: 34,
      scoreWicketsAfter: 1,
      isBoundary: true,
      isWicket: false,
    });
    // Score pair swap (34/4 uses numbers present in payload, but wrong context!)
    expect(validateCommentaryFacts('Kohli hits four, IND 34/4.', fourBall).valid).toBe(false);
    // Over notation mismatch (1.3 uses numbers in payload, wrong over!)
    expect(validateCommentaryFacts('Four on over 1.3, IND 34/1.', fourBall).valid).toBe(false);
    // Delivery runs mismatch (34 is scoreRunsAfter, NOT runs scored on this delivery!)
    expect(validateCommentaryFacts('Kohli scores 34 runs off Starc!', fourBall).valid).toBe(false);
    // Wrong innings reference
    expect(validateCommentaryFacts('Four in the 2nd innings, IND 34/1.', fourBall).valid).toBe(false);
    // False extra claim on a fair ball
    expect(validateCommentaryFacts('Wide ball, Kohli gets four, 34/1.', fourBall).valid).toBe(false);
    // Unrecorded delivery/review descriptors
    expect(validateCommentaryFacts('Great yorker, Kohli scores four, 34/1.', fourBall).valid).toBe(false);
    expect(validateCommentaryFacts('DRS review skipped, four runs for Kohli, 34/1.', fourBall).valid).toBe(false);
    // Strictly grounded line with exact score & over passes!
    expect(validateCommentaryFacts('Four on 3.3! V. Kohli scores 4 runs off M. Starc, IND 34/1.', fourBall).valid).toBe(true);
  });

  it('supports compact JSON commentary schema, shrinks per-ball prompt input, and adjusts capacity estimates', () => {
    const compactRaw = JSON.stringify({
      c: [
        { s: 10, t: 'Kohli picks up four off Starc, score 34/1.' },
        { s: 99, t: 'Unknown seq ignored.' },
        { s: 11, t: 'Dup A' },
        { s: 11, t: 'Dup B' },
      ],
    });
    const parsedCompact = parseCommentaryBatchResponse(compactRaw, new Set([10, 11, 12]));
    expect([...parsedCompact.accepted.keys()]).toEqual([10]);
    expect([...parsedCompact.invalidSeqs].sort()).toEqual([11, 12]);

    const compactObj = buildCompactCommentaryInput(makePayload());
    const legacyObj = {
      seq: 42, cycle: 1, innings: 1, over: 4, ballInOver: 3, overNotation: '3.3', isLegal: true,
      battingTeam: 'IND', bowlingTeam: 'AUS', batter: 'V. Kohli', bowler: 'M. Starc',
      battingRuns: 4, extraType: 'NONE', extraRuns: 0, totalRuns: 4, isBoundary: true,
      isWicket: false, wicketType: null, dismissedPlayer: null, scoreAfter: '34/1', targetRuns: null,
    };
    expect(JSON.stringify(compactObj).length).toBeLessThan(JSON.stringify(legacyObj).length * 0.4);
    expect('x' in compactObj).toBe(false);
    expect('tg' in compactObj).toBe(false);

    // Non-reasoning model requires far fewer tokens than gpt-oss reasoning model.
    const reasTok = estimateCommentaryBatchTokens(5, { model: 'openai/gpt-oss-20b' });
    const nonReasTok = estimateCommentaryBatchTokens(5, { model: 'llama-3.1-8b-instant' });
    expect(nonReasTok).toBeLessThan(reasTok * 0.7);

    // Effective batch size exposes old 2500ms wait mismatch vs aligned 10500ms wait.
    expect(computeEffectiveBatchSize(5, 2_000, 2_500)).toBe(2);
    expect(computeEffectiveBatchSize(5, 2_000, 10_500)).toBe(5);
    expect(computeEffectiveBatchSize(5, 2_500, 10_500)).toBe(5);
    expect(computeEffectiveBatchSize(10, 2_500, 10_500)).toBe(5);

    const cap = assessCommentaryCapacity({
      simulatorIntervalMs: 2_500,
      batchSize: 5,
      batchWaitMs: 10_500,
      maxRequestsPerDay: 900,
      maxTokensPerDay: 180_000,
      interactiveReservedRpd: 300,
      interactiveReservedTpd: 40_000,
      isReasoningModel: false,
      compactPrompt: true,
    });
    expect(cap.effectiveBatchSize).toBe(5);
    expect(cap.dailyDeliveries).toBe(34_560);
    expect(cap.supportsContinuousCoverage).toBe(false);
    expect(cap.requiredRpm).toBeGreaterThan(0);
    expect(cap.requiredTpm).toBeGreaterThan(0);
  });

  it('classifies recoverable quota/429 errors separately and applies bounded jittered deferral', () => {
    expect(isRecoverableQuotaErrorCode('AI_RATE_LIMITED')).toBe(true);
    expect(isRecoverableQuotaErrorCode('BUDGET_COOLDOWN_429')).toBe(true);
    expect(isRecoverableQuotaErrorCode('BUDGET_GLOBAL_RPM_LIMIT')).toBe(true);
    expect(isRecoverableQuotaErrorCode('AI_HTTP_ERROR')).toBe(false);
    expect(isRecoverableQuotaErrorCode('AI_NOT_CONFIGURED')).toBe(false);
    expect(isRecoverableQuotaErrorCode('VALIDATION_FAILED')).toBe(false);

    // Honors Retry-After with small positive jitter (0..500ms).
    expect(computeQuotaDeferralBackoffMs(4_000, () => 0)).toBe(4_000);
    expect(computeQuotaDeferralBackoffMs(4_000, () => 1)).toBe(4_500);
    // Clamps absurdly low/high values safely to [1s, 15m] (+ jitter).
    expect(computeQuotaDeferralBackoffMs(100, () => 0)).toBe(1_000);
    expect(computeQuotaDeferralBackoffMs(99_999_999, () => 0)).toBe(15 * 60_000);
    // Bounded jittered fallback (12s-18s) when Retry-After header is absent.
    expect(computeQuotaDeferralBackoffMs(null, () => 0)).toBe(12_000);
    expect(computeQuotaDeferralBackoffMs(null, () => 0.5)).toBe(15_000);
    expect(computeQuotaDeferralBackoffMs(null, () => 1)).toBe(18_000);
  });
});
