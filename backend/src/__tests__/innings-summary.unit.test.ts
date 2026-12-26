import { describe, expect, it } from 'vitest';
import { AiBudgetManager, assessCommentaryCapacity } from '../modules/ai/index.js';
import {
  buildInningsSummaryContext,
  parseAndValidateInningsSummary,
  type InningsSummaryDeliveryInput,
} from '../modules/innings-summary/index.js';
import { parseRealtimeEnvelope } from '../modules/redis/index.js';

function makeDeliveries(): InningsSummaryDeliveryInput[] {
  return [
    {
      seq: 1,
      overNumber: 1,
      isLegal: true,
      batterId: 'p1',
      batterName: 'Rohit Sharma',
      bowlerId: 'b1',
      bowlerName: 'Mitchell Starc',
      battingRuns: 4,
      extraType: 'NONE',
      extraRuns: 0,
      wideRuns: 0,
      noBallRuns: 0,
      totalRuns: 4,
      isBoundary: true,
      isWicket: false,
      wicketType: null,
      dismissedPlayerId: null,
    },
    {
      seq: 2,
      overNumber: 1,
      isLegal: true,
      batterId: 'p1',
      batterName: 'Rohit Sharma',
      bowlerId: 'b1',
      bowlerName: 'Mitchell Starc',
      battingRuns: 6,
      extraType: 'NONE',
      extraRuns: 0,
      wideRuns: 0,
      noBallRuns: 0,
      totalRuns: 6,
      isBoundary: true,
      isWicket: false,
      wicketType: null,
      dismissedPlayerId: null,
    },
    {
      seq: 3,
      overNumber: 1,
      isLegal: true,
      batterId: 'p1',
      batterName: 'Rohit Sharma',
      bowlerId: 'b1',
      bowlerName: 'Mitchell Starc',
      battingRuns: 0,
      extraType: 'NONE',
      extraRuns: 0,
      wideRuns: 0,
      noBallRuns: 0,
      totalRuns: 0,
      isBoundary: false,
      isWicket: true,
      wicketType: 'BOWLED',
      dismissedPlayerId: 'p1',
    },
    {
      seq: 4,
      overNumber: 1,
      isLegal: true,
      batterId: 'p2',
      batterName: 'Virat Kohli',
      bowlerId: 'b1',
      bowlerName: 'Mitchell Starc',
      battingRuns: 1,
      extraType: 'NONE',
      extraRuns: 0,
      wideRuns: 0,
      noBallRuns: 0,
      totalRuns: 1,
      isBoundary: false,
      isWicket: false,
      wicketType: null,
      dismissedPlayerId: null,
    },
    {
      seq: 5,
      overNumber: 1,
      isLegal: true,
      batterId: 'p3',
      batterName: 'Shubman Gill',
      bowlerId: 'b1',
      bowlerName: 'Mitchell Starc',
      battingRuns: 2,
      extraType: 'NONE',
      extraRuns: 0,
      wideRuns: 0,
      noBallRuns: 0,
      totalRuns: 2,
      isBoundary: false,
      isWicket: false,
      wicketType: null,
      dismissedPlayerId: null,
    },
    {
      seq: 6,
      overNumber: 1,
      isLegal: true,
      batterId: 'p3',
      batterName: 'Shubman Gill',
      bowlerId: 'b1',
      bowlerName: 'Mitchell Starc',
      battingRuns: 0,
      extraType: 'WIDE',
      extraRuns: 1,
      wideRuns: 1,
      noBallRuns: 0,
      totalRuns: 1,
      isBoundary: false,
      isWicket: false,
      wicketType: null,
      dismissedPlayerId: null,
    },
  ];
}

function buildSampleContext(overrides: Partial<Parameters<typeof buildInningsSummaryContext>[0]> = {}) {
  return buildInningsSummaryContext({
    matchId: 'demo',
    maxOvers: 2,
    cycleNumber: 1,
    inningsNumber: 1,
    battingTeam: { code: 'IND', name: 'India' },
    bowlingTeam: { code: 'AUS', name: 'Australia' },
    totalRuns: 14,
    wickets: 1,
    legalBalls: 6,
    extras: { total: 1, wides: 1, noBalls: 0, byes: 0, legByes: 0 },
    targetRuns: null,
    terminalSeq: 6,
    deliveries: makeDeliveries(),
    allPlayerNames: ['Rohit Sharma', 'Virat Kohli', 'Shubman Gill', 'Mitchell Starc', 'Pat Cummins'],
    ...overrides,
  });
}

describe('Phase 12.2 (G2) — Innings Summary Context, Validation & Envelope Tests', () => {
  it('builds deterministic context handling incomplete overs, ties, and zero-wicket innings', () => {
    // Incomplete over (only 3 legal balls) -> highestCompletedOver MUST be null.
    const shortDeliveries = makeDeliveries().slice(0, 2);
    const ctxShort = buildSampleContext({
      totalRuns: 10,
      wickets: 0,
      legalBalls: 2,
      extras: { total: 0, wides: 0, noBalls: 0, byes: 0, legByes: 0 },
      deliveries: shortDeliveries,
    });
    expect(ctxShort.snapshot.highestCompletedOver).toBeNull();
    expect(ctxShort.snapshot.bestBowler?.wickets).toBe(0);
    expect(ctxShort.allowlistedFacts.some((f) => f.factId === 'ECONOMY_BOWLER')).toBe(true);
    expect(ctxShort.allowlistedFacts.length).toBeGreaterThanOrEqual(3);

    // Tied top scorers -> deterministic ballsFaced ASC then name ASC tie-breaker + tiedCount=2.
    const tiedCtx = buildSampleContext({
      deliveries: [
        { ...makeDeliveries()[0]!, batterId: 'p2', batterName: 'Virat Kohli', battingRuns: 6, isBoundary: true },
        { ...makeDeliveries()[0]!, seq: 2, batterId: 'p1', batterName: 'Rohit Sharma', battingRuns: 6, isBoundary: true },
      ],
      totalRuns: 12,
      wickets: 0,
      legalBalls: 2,
    });
    expect(tiedCtx.snapshot.highestScorer?.name).toBe('Rohit Sharma');
    expect(tiedCtx.snapshot.highestScorer?.tiedCount).toBe(2);
  });

  it('accepts valid 3-highlight JSON and rejects malformed, ungrounded, duplicate, or swapped output', () => {
    const ctx = buildSampleContext();

    const valid = parseAndValidateInningsSummary(
      JSON.stringify({
        highlights: [
          {
            factId: 'INNINGS_TOTAL',
            title: 'IND innings total',
            description: 'IND completed innings 1 on 14/1 across 1.0 overs against AUS.',
          },
          {
            factId: 'TOP_BATTER',
            title: 'Rohit leads batting',
            description: 'Rohit Sharma scored 10 runs off 3 balls with one four and one six.',
          },
          {
            factId: 'BEST_BOWLER',
            title: 'Starc strikes once',
            description: 'Mitchell Starc took 1/14 in 1.0 overs for AUS bowling attack.',
          },
        ],
      }),
      ctx,
    );
    expect(valid.valid).toBe(true);
    expect(valid.highlights).toHaveLength(3);
    expect(valid.highlights[1]!.factLine).toContain('Rohit Sharma: 10');

    // Wrong count (2 instead of 3)
    expect(
      parseAndValidateInningsSummary(
        JSON.stringify({ highlights: valid.highlights.slice(0, 2) }),
        ctx,
      ).valid,
    ).toBe(false);

    // Invented number (25 runs on TOP_BATTER where only 10 allowed)
    expect(
      parseAndValidateInningsSummary(
        JSON.stringify({
          highlights: [
            { factId: 'INNINGS_TOTAL', title: 'IND total', description: 'IND posted 14/1 in 1.0 overs.' },
            { factId: 'TOP_BATTER', title: 'Big knock', description: 'Rohit Sharma scored 25 runs quickly.' },
            { factId: 'BEST_BOWLER', title: 'Bowling figure', description: 'Mitchell Starc finished with 1/14.' },
          ],
        }),
        ctx,
      ).valid,
    ).toBe(false);

    // Swapped player attribution (Virat Kohli mentioned on Rohit Sharma's TOP_BATTER fact)
    expect(
      parseAndValidateInningsSummary(
        JSON.stringify({
          highlights: [
            { factId: 'INNINGS_TOTAL', title: 'IND total', description: 'IND posted 14/1 in 1.0 overs.' },
            { factId: 'TOP_BATTER', title: 'Top scorer', description: 'Virat Kohli smashed 10 runs off 3 balls.' },
            { factId: 'BEST_BOWLER', title: 'Bowling figure', description: 'Mitchell Starc finished with 1/14.' },
          ],
        }),
        ctx,
      ).valid,
    ).toBe(false);

    // Cross-fact number leakage (14 from INNINGS_TOTAL used inside TOP_BATTER!)
    expect(
      parseAndValidateInningsSummary(
        JSON.stringify({
          highlights: [
            { factId: 'INNINGS_TOTAL', title: 'IND total', description: 'IND posted 14/1 in 1.0 overs.' },
            { factId: 'TOP_BATTER', title: 'Top scorer', description: 'Rohit Sharma scored 14 runs off 3 balls.' },
            { factId: 'BEST_BOWLER', title: 'Bowling figure', description: 'Mitchell Starc finished with 1/14.' },
          ],
        }),
        ctx,
      ).valid,
    ).toBe(false);

    // Unsupported cricket terminology (shot direction / partnership / record)
    expect(
      parseAndValidateInningsSummary(
        JSON.stringify({
          highlights: [
            { factId: 'INNINGS_TOTAL', title: 'IND total', description: 'IND posted a historic record 14/1 in 1.0 overs.' },
            { factId: 'TOP_BATTER', title: 'Top scorer', description: 'Rohit Sharma scored 10 runs off 3 balls.' },
            { factId: 'BEST_BOWLER', title: 'Bowling figure', description: 'Mitchell Starc finished with 1/14.' },
          ],
        }),
        ctx,
      ).valid,
    ).toBe(false);

    // First innings mentioning target/chase MUST be rejected
    expect(
      parseAndValidateInningsSummary(
        JSON.stringify({
          highlights: [
            { factId: 'INNINGS_TOTAL', title: 'Chase set', description: 'IND chased 14/1 in 1.0 overs for victory.' },
            { factId: 'TOP_BATTER', title: 'Top scorer', description: 'Rohit Sharma scored 10 runs off 3 balls.' },
            { factId: 'BEST_BOWLER', title: 'Bowling figure', description: 'Mitchell Starc finished with 1/14.' },
          ],
        }),
        ctx,
      ).valid,
    ).toBe(false);

    // Duplicate/substantially repeated descriptions MUST be rejected
    expect(
      parseAndValidateInningsSummary(
        JSON.stringify({
          highlights: [
            { factId: 'INNINGS_TOTAL', title: 'First note', description: 'IND delivered strong batting scoring effort during completed action here.' },
            { factId: 'BOUNDARIES', title: 'Second note', description: 'IND delivered strong batting scoring effort during completed action here.' },
            { factId: 'EXTRAS', title: 'Extras note', description: 'AUS conceded 1 extra including 1 wide in total.' },
          ],
        }),
        ctx,
      ).valid,
    ).toBe(false);
  });

  it('rejects wrong victory margin wording for innings 2 chases', () => {
    const chaseCtx = buildSampleContext({
      inningsNumber: 2,
      targetRuns: 14,
      totalRuns: 14,
      wickets: 1,
      legalBalls: 6,
    });
    expect(chaseCtx.snapshot.chaseOutcome).toBe('WON_BY_WICKETS');
    expect(chaseCtx.snapshot.completionReason).toBe('TARGET_CHASED');

    expect(
      parseAndValidateInningsSummary(
        JSON.stringify({
          highlights: [
            { factId: 'CHASE_OUTCOME', title: 'Wrong unit', description: 'IND won by 9 runs chasing target 14.' },
            { factId: 'TOP_BATTER', title: 'Top scorer', description: 'Rohit Sharma scored 10 runs off 3 balls.' },
            { factId: 'BEST_BOWLER', title: 'Bowler note', description: 'Mitchell Starc finished with 1/14.' },
          ],
        }),
        chaseCtx,
      ).valid,
    ).toBe(false);
  });

  it('validates Redis innings.summary envelope and includes summaries in capacity assessment', () => {
    const ctx = buildSampleContext();
    const validEnv = parseRealtimeEnvelope(
      JSON.stringify({
        version: 1,
        originId: 'proc-A',
        type: 'innings.summary',
        matchId: 'demo',
        cycleNumber: 1,
        inningsNumber: 1,
        terminalSeq: 6,
        summary: {
          id: 'sum-1',
          matchId: 'demo',
          matchCycleId: 'cyc-1',
          cycleNumber: 1,
          inningsId: 'inn-1',
          inningsNumber: 1,
          terminalSeq: 6,
          highlights: [
            { factId: 'INNINGS_TOTAL', category: 'innings_total', title: 't1', description: 'd1', factLine: 'f1' },
            { factId: 'TOP_BATTER', category: 'top_batter', title: 't2', description: 'd2', factLine: 'f2' },
            { factId: 'BEST_BOWLER', category: 'best_bowler', title: 't3', description: 'd3', factLine: 'f3' },
          ],
          snapshot: ctx.snapshot,
          provider: 'groq',
          model: 'mock/m',
          generatedAt: new Date().toISOString(),
        },
      }),
    );
    expect(validEnv?.type).toBe('innings.summary');

    // Only 2 highlights -> rejected.
    expect(
      parseRealtimeEnvelope(
        JSON.stringify({
          version: 1,
          originId: 'proc-A',
          type: 'innings.summary',
          matchId: 'demo',
          cycleNumber: 1,
          inningsNumber: 1,
          terminalSeq: 6,
          summary: {
            id: 'sum-1',
            matchId: 'demo',
            matchCycleId: 'cyc-1',
            cycleNumber: 1,
            inningsId: 'inn-1',
            inningsNumber: 1,
            terminalSeq: 6,
            highlights: [{ factId: 'A', category: 'c', title: 't', description: 'd', factLine: 'f' }],
            snapshot: ctx.snapshot,
            provider: 'groq',
            model: 'mock/m',
            generatedAt: new Date().toISOString(),
          },
        }),
      ),
    ).toBeNull();

    const cap = assessCommentaryCapacity({
      simulatorIntervalMs: 2_000,
      batchSize: 5,
      maxRequestsPerDay: 900,
      maxTokensPerDay: 180_000,
      interactiveReservedRpd: 300,
      interactiveReservedTpd: 40_000,
    });
    expect(cap.dailyInningsSummaries).toBeGreaterThan(200);
    expect(cap.estimatedDailySummaryTokens).toBeGreaterThan(200_000);
    expect(cap.supportsContinuousCoverage).toBe(false);
  });

  it('enforces strict interactive reserve isolation from BOTH commentary and innings summaries plus background fairness', () => {
    const budget = new AiBudgetManager({
      provider: 'groq',
      maxRequestsPerMinute: 6,
      maxRequestsPerDay: 60,
      maxTokensPerMinute: 20_000,
      maxTokensPerDay: 200_000,
      maxConcurrent: 10,
      interactiveReservedRpm: 2, // strictly protected for moderation + ask (slots 5..6)
      interactiveReservedRpd: 20,
      interactiveReservedTpd: 40_000,
      summaryReservedBackgroundRpm: 2, // commentary capped at 6 - 2 - 2 = 2; summary capped at 6 - 2 = 4
    });

    // Commentary fills slots 1..2, then blocked at slot 3 (leaves room for summaries + interactive).
    expect(budget.tryAcquire('commentary', 100).allowed).toBe(true);
    expect(budget.tryAcquire('commentary', 100).allowed).toBe(true);
    expect(budget.tryAcquire('commentary', 100).allowed).toBe(false);

    // Innings summaries can use slots 3..4 (remaining background pool), then blocked at slot 5
    // so the interactive reserve (slots 5..6) is NEVER consumed by summaries!
    expect(budget.tryAcquire('innings_summary', 100).allowed).toBe(true);
    expect(budget.tryAcquire('innings_summary', 100).allowed).toBe(true);
    expect(budget.tryAcquire('innings_summary', 100).allowed).toBe(false);

    // Interactive moderation & Ask still succeed inside the protected reserve (slots 5..6).
    expect(budget.tryAcquire('moderation', 100).allowed).toBe(true);
    expect(budget.tryAcquire('ask', 100).allowed).toBe(true);
    expect(budget.tryAcquire('ask', 100).allowed).toBe(false);
  });

  it('reproduces and passes all 6 historical summary validation scenarios without global allowlist loosening', () => {
    // 1. Cycle 55 inn 2: 102 legal balls = 17.0 overs (valid "in 17 overs", invalid "17 wickets").
    const c55i2 = buildSampleContext({
      inningsNumber: 2,
      maxOvers: 20,
      totalRuns: 179,
      wickets: 10,
      legalBalls: 102,
      targetRuns: 227,
    });
    expect(
      parseAndValidateInningsSummary(
        JSON.stringify({
          highlights: [
            { factId: 'INNINGS_TOTAL', title: 'All out in 17 overs', description: 'IND finished on 179/10 in 17 overs chasing target of 227.' },
            { factId: 'BOUNDARIES', title: 'Boundary tally', description: 'IND hit 1 four and 1 six during the innings.' },
            { factId: 'EXTRAS', title: 'Extras conceded', description: 'AUS conceded 1 extra including 1 wide.' },
          ],
        }),
        c55i2,
      ).valid,
    ).toBe(true);
    // Contextual guard: "17 wickets" must STILL fail!
    expect(
      parseAndValidateInningsSummary(
        JSON.stringify({
          highlights: [
            { factId: 'INNINGS_TOTAL', title: 'Bad wickets', description: 'IND lost 17 wickets reaching 179/10.' },
            { factId: 'BOUNDARIES', title: 'Boundary tally', description: 'IND hit 1 four and 1 six.' },
            { factId: 'EXTRAS', title: 'Extras conceded', description: 'AUS conceded 1 extra.' },
          ],
        }),
        c55i2,
      ).valid,
    ).toBe(false);

    // 2. Cycle 50 inn 2: 84 legal balls = 14.0 overs (valid "in 14 overs", invalid "14 runs").
    const c50i2 = buildSampleContext({
      inningsNumber: 2,
      maxOvers: 20,
      totalRuns: 113,
      wickets: 6,
      legalBalls: 84,
      targetRuns: 113,
    });
    expect(
      parseAndValidateInningsSummary(
        JSON.stringify({
          highlights: [
            { factId: 'INNINGS_TOTAL', title: 'Finished in 14 overs', description: 'IND ended on 113/6 in 14 overs against AUS.' },
            { factId: 'BOUNDARIES', title: 'Boundary tally', description: 'IND hit 1 four and 1 six.' },
            { factId: 'EXTRAS', title: 'Extras conceded', description: 'AUS conceded 1 extra.' },
          ],
        }),
        c50i2,
      ).valid,
    ).toBe(true);
    expect(
      parseAndValidateInningsSummary(
        JSON.stringify({
          highlights: [
            { factId: 'INNINGS_TOTAL', title: 'Bad runs', description: 'IND posted 14 runs in total on 113/6.' },
            { factId: 'BOUNDARIES', title: 'Boundary tally', description: 'IND hit 1 four and 1 six.' },
            { factId: 'EXTRAS', title: 'Extras conceded', description: 'AUS conceded 1 extra.' },
          ],
        }),
        c50i2,
      ).valid,
    ).toBe(false);

    // 3 & 4. Cycle 45 inn 2 (K. Yadav 2/14 in 18b = 3.0 ov) & Cycle 55 inn 1 (J. Hazlewood 4/21 in 18b = 3.0 ov).
    const threeOverBowlerDeliveries: InningsSummaryDeliveryInput[] = Array.from({ length: 18 }, (_, i) => ({
      seq: i + 1,
      overNumber: Math.floor(i / 6) + 1,
      isLegal: true,
      batterId: 'p1',
      batterName: 'Rohit Sharma',
      bowlerId: 'b1',
      bowlerName: 'K. Yadav',
      battingRuns: i === 0 ? 4 : i === 1 ? 6 : i === 2 ? 4 : 0,
      extraType: 'NONE' as const,
      extraRuns: 0,
      wideRuns: 0,
      noBallRuns: 0,
      totalRuns: i === 0 ? 4 : i === 1 ? 6 : i === 2 ? 4 : 0,
      isBoundary: i === 0 || i === 2 || i === 1,
      isWicket: i === 3 || i === 4,
      wicketType: i === 3 || i === 4 ? 'BOWLED' : null,
      dismissedPlayerId: i === 3 || i === 4 ? 'p1' : null,
    }));
    const c45i2 = buildSampleContext({
      inningsNumber: 2,
      maxOvers: 20,
      totalRuns: 172,
      wickets: 5,
      legalBalls: 120,
      targetRuns: 249,
      deliveries: threeOverBowlerDeliveries,
      allPlayerNames: ['Rohit Sharma', 'K. Yadav'],
    });
    expect(
      parseAndValidateInningsSummary(
        JSON.stringify({
          highlights: [
            { factId: 'INNINGS_TOTAL', title: 'IND total', description: 'IND made 172/5 in 20 overs chasing target of 249.' },
            { factId: 'BEST_BOWLER', title: 'Yadav takes 2', description: 'K. Yadav returned 2/14 in 3 overs for AUS.' },
            { factId: 'EXTRAS', title: 'Extras', description: 'AUS conceded 1 extra including 1 wide.' },
          ],
        }),
        c45i2,
      ).valid,
    ).toBe(true);
    // Contextual guard: "3 wickets" for a 2-wicket bowler who bowled 3.0 overs must STILL fail!
    expect(
      parseAndValidateInningsSummary(
        JSON.stringify({
          highlights: [
            { factId: 'INNINGS_TOTAL', title: 'IND total', description: 'IND made 172/5 in 20 overs.' },
            { factId: 'BEST_BOWLER', title: 'Bad wickets', description: 'K. Yadav claimed 3 wickets in 3 overs.' },
            { factId: 'EXTRAS', title: 'Extras', description: 'AUS conceded 1 extra.' },
          ],
        }),
        c45i2,
      ).valid,
    ).toBe(false);

    // 5. Cycle 42 inn 2: target 188 in INNINGS_TOTAL is allowed in target phrasing, rejected as score.
    const c42i2 = buildSampleContext({
      inningsNumber: 2,
      maxOvers: 20,
      totalRuns: 190,
      wickets: 6,
      legalBalls: 116,
      targetRuns: 188,
    });
    expect(
      parseAndValidateInningsSummary(
        JSON.stringify({
          highlights: [
            { factId: 'INNINGS_TOTAL', title: 'Target chased', description: 'IND reached 190/6 in 19.2 overs chasing target of 188.' },
            { factId: 'BOUNDARIES', title: 'Boundary tally', description: 'IND hit 1 four and 1 six.' },
            { factId: 'EXTRAS', title: 'Extras', description: 'AUS conceded 1 extra.' },
          ],
        }),
        c42i2,
      ).valid,
    ).toBe(true);
    // Target 188 rejected when used as score, wrong target 189 rejected!
    expect(
      parseAndValidateInningsSummary(
        JSON.stringify({
          highlights: [
            { factId: 'INNINGS_TOTAL', title: 'Wrong target', description: 'IND reached 190/6 chasing target of 189.' },
            { factId: 'BOUNDARIES', title: 'Boundary tally', description: 'IND hit 1 four and 1 six.' },
            { factId: 'EXTRAS', title: 'Extras', description: 'AUS conceded 1 extra.' },
          ],
        }),
        c42i2,
      ).valid,
    ).toBe(false);
    // Incomplete over (19.2 = 116 balls): bare "in 19 overs" rejected, "19 overs and 2 balls" accepted!
    expect(
      parseAndValidateInningsSummary(
        JSON.stringify({
          highlights: [
            { factId: 'INNINGS_TOTAL', title: 'Rounded down', description: 'IND reached 190/6 in 19 overs.' },
            { factId: 'BOUNDARIES', title: 'Boundary tally', description: 'IND hit 1 four and 1 six.' },
            { factId: 'EXTRAS', title: 'Extras', description: 'AUS conceded 1 extra.' },
          ],
        }),
        c42i2,
      ).valid,
    ).toBe(false);
    expect(
      parseAndValidateInningsSummary(
        JSON.stringify({
          highlights: [
            { factId: 'INNINGS_TOTAL', title: 'Exact balls', description: 'IND reached 190/6 in 19 overs and 2 balls.' },
            { factId: 'BOUNDARIES', title: 'Boundary tally', description: 'IND hit 1 four and 1 six.' },
            { factId: 'EXTRAS', title: 'Extras', description: 'AUS conceded 1 extra.' },
          ],
        }),
        c42i2,
      ).valid,
    ).toBe(true);

    // 6. Cycle 40 inn 2: BEST_OVER still rejects speculative term ("turning point") while accepting facts.
    const c40i2 = buildSampleContext({
      inningsNumber: 2,
      maxOvers: 20,
      totalRuns: 160,
      wickets: 6,
      legalBalls: 92,
      targetRuns: 155,
    });
    expect(
      parseAndValidateInningsSummary(
        JSON.stringify({
          highlights: [
            { factId: 'BEST_OVER', title: 'Big over', description: 'Over 1 produced 14 runs as the turning point.' },
            { factId: 'BOUNDARIES', title: 'Boundaries', description: 'IND hit 1 four and 1 six.' },
            { factId: 'EXTRAS', title: 'Extras', description: 'AUS conceded 1 extra.' },
          ],
        }),
        c40i2,
      ).valid,
    ).toBe(false);
    expect(
      parseAndValidateInningsSummary(
        JSON.stringify({
          highlights: [
            { factId: 'BEST_OVER', title: 'Over 1 high score', description: 'Over 1 produced 14 runs with 1 wicket.' },
            { factId: 'BOUNDARIES', title: 'Boundaries', description: 'IND hit 1 four and 1 six.' },
            { factId: 'EXTRAS', title: 'Extras', description: 'AUS conceded 1 extra.' },
          ],
        }),
        c40i2,
      ).valid,
    ).toBe(true);
  });

  it('blocks adversarial non-numeric claims, wrong teams, factLine contradictions, and paraphrases; allows valid Innings 1 target', () => {
    const ctx = buildSampleContext();

    // Legitimate first-innings target establishment (14 + 1 = 15) MUST pass!
    const validTarget = parseAndValidateInningsSummary(
      JSON.stringify({
        highlights: [
          {
            factId: 'INNINGS_TOTAL',
            title: 'IND sets target',
            description: 'IND finished on 14/1 in 1.0 overs, setting a target of 15.',
          },
          {
            factId: 'TOP_BATTER',
            title: 'Rohit leads batting',
            description: 'Rohit Sharma scored 10 runs off 3 balls with one four and one six.',
          },
          {
            factId: 'BEST_BOWLER',
            title: 'Starc strikes once',
            description: 'Mitchell Starc took 1/14 in 1.0 overs for AUS.',
          },
        ],
      }),
      ctx,
    );
    expect(validTarget.valid).toBe(true);

    // Wrong first-innings target (16 instead of 15) MUST be rejected.
    expect(
      parseAndValidateInningsSummary(
        JSON.stringify({
          highlights: [
            { factId: 'INNINGS_TOTAL', title: 'Bad target', description: 'IND finished on 14/1, setting a target of 16.' },
            { factId: 'TOP_BATTER', title: 'Rohit leads', description: 'Rohit Sharma scored 10 runs off 3 balls.' },
            { factId: 'BEST_BOWLER', title: 'Starc bowls', description: 'Mitchell Starc took 1/14 in 1.0 overs.' },
          ],
        }),
        ctx,
      ).valid,
    ).toBe(false);

    // Non-numeric match-winning / masterclass claim MUST be rejected.
    expect(
      parseAndValidateInningsSummary(
        JSON.stringify({
          highlights: [
            { factId: 'INNINGS_TOTAL', title: 'IND total', description: 'IND posted 14/1 in 1.0 overs.' },
            { factId: 'TOP_BATTER', title: 'Great knock', description: 'Rohit Sharma played a match-winning masterclass.' },
            { factId: 'BEST_BOWLER', title: 'Starc bowls', description: 'Mitchell Starc took 1/14 in 1.0 overs.' },
          ],
        }),
        ctx,
      ).valid,
    ).toBe(false);

    // External team ("England") or fact-wrong team ("AUS" on IND-only TOP_BATTER) MUST be rejected.
    expect(
      parseAndValidateInningsSummary(
        JSON.stringify({
          highlights: [
            { factId: 'INNINGS_TOTAL', title: 'Wrong nation', description: 'England posted 14/1 in 1.0 overs.' },
            { factId: 'TOP_BATTER', title: 'Rohit leads', description: 'Rohit Sharma scored 10 runs off 3 balls.' },
            { factId: 'BEST_BOWLER', title: 'Starc bowls', description: 'Mitchell Starc took 1/14 in 1.0 overs.' },
          ],
        }),
        ctx,
      ).valid,
    ).toBe(false);
    expect(
      parseAndValidateInningsSummary(
        JSON.stringify({
          highlights: [
            { factId: 'INNINGS_TOTAL', title: 'IND total', description: 'IND posted 14/1 in 1.0 overs.' },
            { factId: 'TOP_BATTER', title: 'Wrong side', description: 'Rohit Sharma scored 10 runs for AUS.' },
            { factId: 'BEST_BOWLER', title: 'Starc bowls', description: 'Mitchell Starc took 1/14 in 1.0 overs.' },
          ],
        }),
        ctx,
      ).valid,
    ).toBe(false);

    // Contradicting dismissal status ("unbeaten" when Rohit Sharma was BOWLED) MUST be rejected.
    expect(
      parseAndValidateInningsSummary(
        JSON.stringify({
          highlights: [
            { factId: 'INNINGS_TOTAL', title: 'IND total', description: 'IND posted 14/1 in 1.0 overs.' },
            { factId: 'TOP_BATTER', title: 'Unbeaten?', description: 'Rohit Sharma stayed unbeaten on 10 runs.' },
            { factId: 'BEST_BOWLER', title: 'Starc bowls', description: 'Mitchell Starc took 1/14 in 1.0 overs.' },
          ],
        }),
        ctx,
      ).valid,
    ).toBe(false);

    // Paraphrased repeat (high content-token overlap across different categories) MUST be rejected.
    expect(
      parseAndValidateInningsSummary(
        JSON.stringify({
          highlights: [
            { factId: 'INNINGS_TOTAL', title: 'Batting mark', description: 'IND batters produced strong boundary scoring totals against AUS bowling.' },
            { factId: 'BOUNDARIES', title: 'Boundary mark', description: 'IND batters produced strong boundary scoring totals against AUS attack.' },
            { factId: 'EXTRAS', title: 'Extras conceded', description: 'AUS gave away 1 extra including 1 wide.' },
          ],
        }),
        ctx,
      ).valid,
    ).toBe(false);
  });

  it('accepts natural target phrasing in innings-2 INNINGS_TOTAL while still rejecting wrong targets or non-target numbers', () => {
    const chaseCtx = buildInningsSummaryContext({
      matchId: 'demo',
      maxOvers: 20,
      cycleNumber: 103,
      inningsNumber: 2,
      battingTeam: { code: 'AUS', name: 'Australia (Simulated)' },
      bowlingTeam: { code: 'IND', name: 'India (Simulated)' },
      totalRuns: 202,
      wickets: 7,
      legalBalls: 112,
      extras: { total: 4, wides: 2, noBalls: 1, byes: 1, legByes: 0 },
      targetRuns: 201,
      terminalSeq: 220,
      deliveries: makeDeliveries(),
      allPlayerNames: ['Rohit Sharma', 'Virat Kohli', 'Shubman Gill', 'Mitchell Starc'],
    });

    const validPhrasings = [
      'AUS scored 202/7 in 18.4 overs after chasing down 201.',
      'AUS finished on 202/7 in 18.4 overs to overhaul 201.',
      'AUS reached 202/7 in 18.4 overs against a 201-run target.',
      'AUS posted 202/7 in 18.4 overs (target: 201).',
      'AUS replied with 202/7 in 18.4 overs, passing 201.',
    ];
    for (const desc of validPhrasings) {
      const res = parseAndValidateInningsSummary(
        JSON.stringify({
          highlights: [
            { factId: 'INNINGS_TOTAL', title: 'AUS chase total', description: desc },
            { factId: 'BOUNDARIES', title: 'Boundary output', description: 'AUS hit 1 four and 1 six in the innings.' },
            { factId: 'EXTRAS', title: 'Extras conceded', description: 'IND gave away 4 extras including 2 wides.' },
          ],
        }),
        chaseCtx,
      );
      expect(res.valid, `${desc} -> ${res.reason}`).toBe(true);
    }

    // Wrong target number in chase phrasing MUST still be rejected.
    expect(
      parseAndValidateInningsSummary(
        JSON.stringify({
          highlights: [
            { factId: 'INNINGS_TOTAL', title: 'Bad target', description: 'AUS scored 202/7 in 18.4 overs after chasing down 199.' },
            { factId: 'BOUNDARIES', title: 'Boundary output', description: 'AUS hit 1 four and 1 six in the innings.' },
            { factId: 'EXTRAS', title: 'Extras conceded', description: 'IND gave away 4 extras including 2 wides.' },
          ],
        }),
        chaseCtx,
      ).valid,
    ).toBe(false);

    // Bare non-target usage of targetRuns (e.g. claiming 201 wickets/runs) MUST still be rejected.
    expect(
      parseAndValidateInningsSummary(
        JSON.stringify({
          highlights: [
            { factId: 'INNINGS_TOTAL', title: 'Wrong total', description: 'AUS finished on 201 runs in 18.4 overs.' },
            { factId: 'BOUNDARIES', title: 'Boundary output', description: 'AUS hit 1 four and 1 six in the innings.' },
            { factId: 'EXTRAS', title: 'Extras conceded', description: 'IND gave away 4 extras including 2 wides.' },
          ],
        }),
        chaseCtx,
      ).valid,
    ).toBe(false);
  });
});
