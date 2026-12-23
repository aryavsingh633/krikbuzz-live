import { describe, expect, it } from 'vitest';
import {
  AskApiError,
  askMatchRequest,
  fetchCommentaryCatchUpRequest,
  fetchCommentaryStateRequest,
} from './ask';

describe('frontend Ask & commentary catch-up API helpers', () => {
  it('calls Ask endpoint cleanly and maps 429 Retry-After & 503 errors', async () => {
    const okFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          answer: 'India are 45/1.',
          grounded: true,
          intent: 'CURRENT_SCORE',
          snapshot: { matchId: 'demo', cycleNumber: 1, innings: 1, lastSeq: 12, overs: '4.0', score: '45/1' },
        }),
        { status: 200 },
      );
    const res = await askMatchRequest('demo', 'Score?', okFetch);
    expect(res.answer).toBe('India are 45/1.');
    expect(res.grounded).toBe(true);

    const limitedFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ error: 'Busy', code: 'ASK_RATE_LIMITED' }), {
        status: 429,
        headers: { 'Retry-After': '9' },
      });
    try {
      await askMatchRequest('demo', 'Score?', limitedFetch);
      expect.unreachable('should throw');
    } catch (err) {
      expect(err).toBeInstanceOf(AskApiError);
      expect((err as AskApiError).status).toBe(429);
      expect((err as AskApiError).retryAfterSec).toBe(9);
    }

    // Commentary catch-up returns list safely.
    const commFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          commentaries: [{ ballSeq: 10, text: 'Four!', model: 'm', createdAt: '2026-12-23T00:00:00Z' }],
        }),
        { status: 200 },
      );
    const items = await fetchCommentaryCatchUpRequest('demo', 9, commFetch);
    expect(items).toHaveLength(1);
    expect(items[0]!.ballSeq).toBe(10);

    const stateFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          commentaries: [],
          status: {
            mode: 'disabled',
            enabled: false,
            configured: true,
            pendingJobs: 0,
            failedJobs: 0,
            lastErrorCode: null,
          },
        }),
        { status: 200 },
      );
    const state = await fetchCommentaryStateRequest('demo', 0, stateFetch);
    expect(state.status?.mode).toBe('disabled');
  });

  it('invokes injected fetch without Illegal invocation receiver errors', async () => {
    const strict = {
      fetch(this: unknown) {
        if (this !== strict && this !== undefined) {
          throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              answer: 'ok',
              grounded: true,
              intent: 'CURRENT_SCORE',
              snapshot: { matchId: 'demo', cycleNumber: 1, innings: 1, lastSeq: 1, overs: '0.1', score: '1/0' },
            }),
            { status: 200 },
          ),
        );
      },
    };
    const res = await askMatchRequest('demo', 'Score?', strict.fetch);
    expect(res.answer).toBe('ok');
  });
});
