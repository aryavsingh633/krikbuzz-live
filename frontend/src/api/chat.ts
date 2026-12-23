import type { ChatMessageDto } from '../types/realtime';

export const MAX_CHAT_MESSAGE_CODE_POINTS = 500;

export interface ChatHistoryResponse {
  matchId: string;
  messages: ChatMessageDto[];
  hasMore: boolean;
  nextBeforeCursor: string | null;
  nextAfterCursor: string | null;
  latestCursor: string | null;
}

export class ChatApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterSec: number | null;

  constructor(
    status: number,
    message: string,
    code: string,
    retryAfterSec: number | null = null,
  ) {
    super(message);
    this.name = 'ChatApiError';
    this.status = status;
    this.code = code;
    this.retryAfterSec = retryAfterSec;
  }
}

/** Context-safe wrapper around global fetch to avoid WebIDL "Illegal invocation". */
const defaultFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);

/** Counts Unicode code points (matches PostgreSQL VARCHAR(500) & backend validation). */
export function countCodePoints(text: string): number {
  return Array.from(text).length;
}

/** Parses numeric Retry-After headers safely into a positive integer number of seconds. */
export function parseRetryAfterSeconds(headerValue: string | null): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return null;
  return Math.min(parsed, 3600);
}

export interface FetchChatHistoryOptions {
  limit?: number;
  before?: string | null;
  after?: string | null;
}

export async function fetchChatHistoryRequest(
  matchId: string,
  options: FetchChatHistoryOptions = {},
  fetchFn: typeof fetch = defaultFetch,
  signal?: AbortSignal,
): Promise<ChatHistoryResponse> {
  const params = new URLSearchParams();
  if (options.limit !== undefined) params.set('limit', String(options.limit));
  if (options.before) params.set('before', options.before);
  if (options.after) params.set('after', options.after);
  const qs = params.toString();
  const url = `/api/matches/${encodeURIComponent(matchId)}/chat${qs ? `?${qs}` : ''}`;

  const runFetch = fetchFn;
  const res = await runFetch(url, { cache: 'no-store', signal });
  const body = (await res.json().catch(() => null)) as
    | (ChatHistoryResponse & { error?: string; code?: string })
    | null;

  if (!res.ok || !body || !Array.isArray(body.messages)) {
    const retryAfter = parseRetryAfterSeconds(res.headers.get('Retry-After'));
    throw new ChatApiError(
      res.status,
      body?.error ?? `Failed to load chat messages (HTTP ${res.status})`,
      body?.code ?? `HTTP_${res.status}`,
      retryAfter,
    );
  }
  return body;
}

/**
 * Posts a single fan chat message.
 * Callers must NEVER automatically retry this POST after an ambiguous network failure,
 * because the server may have already moderated, persisted, and broadcast the message.
 */
export async function postChatMessageRequest(
  matchId: string,
  token: string,
  text: string,
  fetchFn: typeof fetch = defaultFetch,
  signal?: AbortSignal,
): Promise<ChatMessageDto> {
  const runFetch = fetchFn;
  const res = await runFetch(`/api/matches/${encodeURIComponent(matchId)}/chat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ text }),
    signal,
  });

  const body = (await res.json().catch(() => null)) as
    | { message?: ChatMessageDto; error?: string; code?: string }
    | null;

  if (!res.ok || !body?.message) {
    const retryAfter = parseRetryAfterSeconds(res.headers.get('Retry-After'));
    throw new ChatApiError(
      res.status,
      body?.error ?? `Unable to send message (HTTP ${res.status})`,
      body?.code ?? `HTTP_${res.status}`,
      retryAfter,
    );
  }
  return body.message;
}
