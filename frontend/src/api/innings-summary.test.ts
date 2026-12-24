import { describe, expect, it } from 'vitest';
import { fetchInningsSummariesRequest } from './innings-summary';
import { mergeLiveInningsSummary } from '../components/InningsSummaryPanel';
import { parseServerStreamEvent } from '../services/websocket';
import type { InningsSummaryApiResponse, InningsSummaryStreamEvent } from '../types/realtime';

function makeSummaryEvent(overrides: Partial<InningsSummaryStreamEvent> = {}): InningsSummaryStreamEvent {
  return {
    type: 'innings.summary',
    matchId: 'demo',
    cycleNumber: 2,
    inningsNumber: 1,
    terminalSeq: 125,
    summary: {
      id: 'sum-cyc2-inn1',
      matchId: 'demo',
      matchCycleId: 'cyc-2',
      cycleNumber: 2,
      inningsId: 'inn-2-1',
      inningsNumber: 1,
      terminalSeq: 125,
      highlights: [
        { factId: 'F1', category: 'innings_total', title: 'Total', description: 'IND posted 150/4.', factLine: 'IND 150/4' },
        { factId: 'F2', category: 'top_batter', title: 'Top batter', description: 'Lead batter scored 55.', factLine: 'A: 55' },
        { factId: 'F3', category: 'best_bowler', title: 'Best bowler', description: 'Bowler took 2/20.', factLine: 'B: 2/20' },
      ],
      snapshot: {
        matchId: 'demo',
        cycleNumber: 2,
        inningsNumber: 1,
        battingTeam: { code: 'IND', name: 'India' },
        bowlingTeam: { code: 'AUS', name: 'Australia' },
        totalRuns: 150,
        wickets: 4,
        legalBalls: 120,
        maxOvers: 20,
        overs: '20.0',
        runRate: 7.5,
        targetRuns: null,
        chaseOutcome: null,
        marginText: null,
        completionReason: 'OVERS_COMPLETED',
        terminalSeq: 125,
      },
      provider: 'groq',
      model: 'mock/m',
      generatedAt: '2026-12-24T12:00:00.000Z',
    },
    ...overrides,
  };
}

describe('frontend innings summary helpers', () => {
  it('invokes injected fetch without corrupting receiver (Chrome Illegal invocation guard)', async () => {
    const sentinel = globalThis;
    const strictFetch = function (this: unknown, input: RequestInfo | URL) {
      if (this !== sentinel && this !== undefined) {
        throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
      }
      expect(String(input)).toBe('/api/matches/demo/innings-summaries?cycle=2');
      return Promise.resolve(
        new Response(
          JSON.stringify({ matchId: 'demo', cycleNumber: 2, cycleStatus: 'LIVE', summaries: [] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    } as typeof fetch;

    const res = await fetchInningsSummariesRequest('demo', 2, strictFetch);
    expect(res.cycleNumber).toBe(2);
  });

  it('parses valid innings.summary WS frames and ignores malformed payloads', () => {
    const ev = makeSummaryEvent();
    expect(parseServerStreamEvent(JSON.stringify(ev))?.type).toBe('innings.summary');
    expect(
      parseServerStreamEvent(
        JSON.stringify({ ...ev, summary: { ...ev.summary, highlights: [ev.summary.highlights[0]] } }),
      ),
    ).toBeNull();
  });

  it('merges live summaries cleanly, deduplicates by id, and blocks stale-cycle updates', () => {
    const base: InningsSummaryApiResponse = {
      matchId: 'demo',
      cycleNumber: 2,
      cycleStatus: 'LIVE',
      summaries: [
        {
          inningsNumber: 1,
          inningsId: 'inn-2-1',
          inningsStatus: 'COMPLETED',
          status: 'PENDING',
          errorCode: null,
          attempts: 0,
          maxAttempts: 3,
          summary: null,
        },
      ],
    };

    const ev = makeSummaryEvent();
    // Stale cycle event (cycle 1 while viewing cycle 2) MUST be ignored.
    expect(mergeLiveInningsSummary(base, makeSummaryEvent({ cycleNumber: 1 }), 'demo', 2)).toBe(base);
    // Different matchId MUST be ignored.
    expect(mergeLiveInningsSummary(base, makeSummaryEvent({ matchId: 'other' }), 'demo', 2)).toBe(base);

    const updated = mergeLiveInningsSummary(base, ev, 'demo', 2);
    expect(updated?.summaries[0]?.status).toBe('COMPLETED');
    expect(updated?.summaries[0]?.summary?.id).toBe('sum-cyc2-inn1');

    // Duplicate delivery returns exact same object reference (zero redundant re-render).
    expect(mergeLiveInningsSummary(updated, ev, 'demo', 2)).toBe(updated);
  });
});
