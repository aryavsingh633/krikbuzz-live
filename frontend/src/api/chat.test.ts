import { describe, expect, it } from 'vitest';
import {
  ChatApiError,
  countCodePoints,
  fetchChatHistoryRequest,
  parseRetryAfterSeconds,
  postChatMessageRequest,
} from './chat';

describe('frontend chat API helpers', () => {
  it('counts Unicode code points accurately for emojis and Hindi script', () => {
    expect(countCodePoints('🔥🏏')).toBe(2);
    expect(countCodePoints('विराट')).toBe(5);
    expect(countCodePoints('Six!')).toBe(4);
  });

  it('parses Retry-After header seconds safely', () => {
    expect(parseRetryAfterSeconds('7')).toBe(7);
    expect(parseRetryAfterSeconds(' 12 ')).toBe(12);
    expect(parseRetryAfterSeconds('0')).toBeNull();
    expect(parseRetryAfterSeconds('abc')).toBeNull();
    expect(parseRetryAfterSeconds(null)).toBeNull();
  });

  it('passes query params cleanly for history & catch-up and throws typed ChatApiError on 422/429/503', async () => {
    let seenUrl = '';
    const okFetch: typeof fetch = async (input) => {
      seenUrl = String(input);
      return new Response(
        JSON.stringify({
          matchId: 'demo',
          messages: [],
          hasMore: false,
          nextBeforeCursor: null,
          nextAfterCursor: null,
          latestCursor: null,
        }),
        { status: 200 },
      );
    };
    await fetchChatHistoryRequest('demo', { limit: 25, after: 'abc123' }, okFetch);
    expect(seenUrl).toBe('/api/matches/demo/chat?limit=25&after=abc123');

    const rateLimitedFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ error: 'Too fast', code: 'CHAT_RATE_LIMITED' }), {
        status: 429,
        headers: { 'Retry-After': '6' },
      });
    try {
      await postChatMessageRequest('demo', 'tok', 'hi', rateLimitedFetch);
      expect.unreachable('should throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ChatApiError);
      expect((err as ChatApiError).status).toBe(429);
      expect((err as ChatApiError).retryAfterSec).toBe(6);
    }

    const rejectedFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ error: 'Blocked', code: 'CHAT_MODERATION_REJECTED' }), {
        status: 422,
      });
    await expect(postChatMessageRequest('demo', 'tok', 'bad', rejectedFetch)).rejects.toMatchObject({
      status: 422,
      code: 'CHAT_MODERATION_REJECTED',
    });

    const unavailableFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ error: 'Down', code: 'MODERATION_UNAVAILABLE' }), {
        status: 503,
      });
    await expect(
      postChatMessageRequest('demo', 'tok', 'hi', unavailableFetch),
    ).rejects.toMatchObject({
      status: 503,
      code: 'MODERATION_UNAVAILABLE',
    });
  });

  it('invokes injected fetch without Illegal invocation receiver errors', async () => {
    const strict = {
      fetch(this: unknown, input: RequestInfo | URL, _init?: RequestInit) {
        if (this !== strict && this !== undefined) {
          throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              message: {
                id: 'm1',
                matchId: 'demo',
                authorName: 'Riya',
                text: String(input),
                createdAt: '2026-12-22T19:00:00.000Z',
              },
            }),
            { status: 201 },
          ),
        );
      },
    };
    const msg = await postChatMessageRequest('demo', 'tok', 'hello', strict.fetch);
    expect(msg.id).toBe('m1');
  });
});
