import { describe, expect, it, vi } from 'vitest';
import {
  fetchMatchesRequest,
  fetchScorecardRequest,
  MatchApiError,
  simulateStepRequest,
} from './matches';

describe('matches API client', () => {
  it('loads matches from GET /api/matches and handles receiver-sensitive fetch', async () => {
    const sample = {
      id: 'demo',
      title: 'IND vs AUS',
      isSimulated: true,
      simEnabled: true,
      status: 'LIVE' as const,
      lastSeq: 12,
      cycleNumber: 1,
      maxOvers: 20,
      resultSummary: null,
      teamA: { code: 'IND', name: 'India' },
      teamB: { code: 'AUS', name: 'Australia' },
      currentInnings: null,
    };

    const receiverSensitiveFetch = function (this: unknown) {
      if (this !== globalThis && this !== undefined) {
        throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
      }
      return Promise.resolve(
        new Response(JSON.stringify({ matches: [sample] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    } as typeof fetch;

    const matches = await fetchMatchesRequest(receiverSensitiveFetch);
    expect(matches).toHaveLength(1);
    expect(matches[0]!.id).toBe('demo');
  });

  it('throws MatchApiError when scorecard returns 404', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: 'Match not found', code: 'MATCH_NOT_FOUND' }), {
        status: 404,
      }),
    );

    await expect(fetchScorecardRequest('missing', fetchMock)).rejects.toMatchObject<
      Partial<MatchApiError>
    >({ status: 404, code: 'MATCH_NOT_FOUND' });
  });

  it('sends Bearer token and { action: "step" } on simulateStepRequest', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          action: 'step',
          matchId: 'demo',
          simEnabled: true,
          ball: { type: 'ball', seq: 13, eventCode: '4', isWicket: false },
        }),
        { status: 200 },
      ),
    );

    const result = await simulateStepRequest('demo', 'admin-jwt', fetchMock);
    expect(result.ball.seq).toBe(13);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/matches/demo/simulate',
      expect.objectContaining({
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer admin-jwt',
        },
        body: JSON.stringify({ action: 'step' }),
      }),
    );
  });

  it('surfaces HTTP 403 on unauthorized simulate step', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: 'Forbidden', code: 'FORBIDDEN' }), {
        status: 403,
      }),
    );

    await expect(simulateStepRequest('demo', 'fan-jwt', fetchMock)).rejects.toMatchObject<
      Partial<MatchApiError>
    >({ status: 403, code: 'FORBIDDEN' });
  });
});
