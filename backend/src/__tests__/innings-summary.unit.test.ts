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

  it('enforces strict 3-tier quota priority (interactive > innings_summary > commentary)', () => {
    const budget = new AiBudgetManager({
      provider: 'groq',
      maxRequestsPerMinute: 6,
      maxRequestsPerDay: 60,
      maxTokensPerMinute: 20_000,
      maxTokensPerDay: 200_000,
      maxConcurrent: 10,
      interactiveReservedRpm: 4, // commentary cap=2, summary cap=4, interactive cap=6
      interactiveReservedRpd: 20,
      interactiveReservedTpd: 40_000,
    });

    // Commentary fills slots 1..2, then blocked at slot 3 (leaves 4 RPM for summaries + interactive).
    expect(budget.tryAcquire('commentary', 100).allowed).toBe(true);
    expect(budget.tryAcquire('commentary', 100).allowed).toBe(true);
    expect(budget.tryAcquire('commentary', 100).allowed).toBe(false);

    // Innings summaries can use slots 3..4, then blocked at slot 5 (protects 2 RPM strictly for interactive!).
    expect(budget.tryAcquire('innings_summary', 100).allowed).toBe(true);
    expect(budget.tryAcquire('innings_summary', 100).allowed).toBe(true);
    expect(budget.tryAcquire('innings_summary', 100).allowed).toBe(false);

    // Interactive moderation & Ask still succeed inside the protected reserve (slots 5..6).
    expect(budget.tryAcquire('moderation', 100).allowed).toBe(true);
    expect(budget.tryAcquire('ask', 100).allowed).toBe(true);
    expect(budget.tryAcquire('ask', 100).allowed).toBe(false);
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
});
