export const MAX_ASK_QUESTION_LENGTH = 300;
export const MIN_ASK_QUESTION_LENGTH = 3;

export interface AskSnapshotMeta {
  matchId: string;
  cycleNumber: number;
  innings: number | null;
  lastSeq: number;
  overs: string | null;
  score: string | null;
}

export interface AskMatchResponse {
  answer: string;
  grounded: boolean;
  intent: string;
  snapshot: AskSnapshotMeta;
}

export interface CommentaryCatchUpItem {
  ballSeq: number;
  text: string;
  model: string;
  createdAt: string;
}

export type CommentaryStatusMode = 'disabled' | 'pending' | 'active' | 'unavailable';

export interface CommentaryRuntimeStatus {
  mode: CommentaryStatusMode;
  enabled: boolean;
  configured: boolean;
  pendingJobs: number;
  failedJobs: number;
  lastErrorCode: string | null;
}

export interface CommentaryCatchUpResponse {
  commentaries: CommentaryCatchUpItem[];
  status: CommentaryRuntimeStatus | null;
}

export class AskApiError extends Error {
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
    this.name = 'AskApiError';
    this.status = status;
    this.code = code;
    this.retryAfterSec = retryAfterSec;
  }
}

/** Context-safe wrapper around native fetch to avoid WebIDL "Illegal invocation". */
const defaultFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);

function parseRetryAfter(header: string | null): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) && n >= 1 ? Math.min(n, 3600) : null;
}

/**
 * Calls POST /api/matches/:id/ask once (never auto-retried on network errors).
 */
export async function askMatchRequest(
  matchId: string,
  question: string,
  fetchFn: typeof fetch = defaultFetch,
  signal?: AbortSignal,
): Promise<AskMatchResponse> {
  const runFetch = fetchFn;
  const res = await runFetch(`/api/matches/${encodeURIComponent(matchId)}/ask`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question }),
    signal,
  });

  const body = (await res.json().catch(() => null)) as
    | (AskMatchResponse & { error?: string; code?: string })
    | null;

  if (!res.ok || !body || typeof body.answer !== 'string') {
    throw new AskApiError(
      res.status,
      body?.error ?? `Unable to answer question (HTTP ${res.status})`,
      body?.code ?? `HTTP_${res.status}`,
      parseRetryAfter(res.headers.get('Retry-After')),
    );
  }

  return body;
}

export async function fetchCommentaryCatchUpRequest(
  matchId: string,
  afterSeq: number,
  fetchFn: typeof fetch = defaultFetch,
  signal?: AbortSignal,
): Promise<CommentaryCatchUpItem[]> {
  const result = await fetchCommentaryStateRequest(matchId, afterSeq, fetchFn, signal);
  return result.commentaries;
}

export async function fetchCommentaryStateRequest(
  matchId: string,
  afterSeq: number,
  fetchFn: typeof fetch = defaultFetch,
  signal?: AbortSignal,
): Promise<CommentaryCatchUpResponse> {
  const runFetch = fetchFn;
  const res = await runFetch(
    `/api/matches/${encodeURIComponent(matchId)}/commentary?afterSeq=${Math.max(0, afterSeq)}&limit=60`,
    { cache: 'no-store', signal },
  );
  if (!res.ok) return { commentaries: [], status: null };
  const body = (await res.json().catch(() => null)) as
    | {
        commentaries?: CommentaryCatchUpItem[];
        status?: CommentaryRuntimeStatus | null;
      }
    | null;
  return {
    commentaries: Array.isArray(body?.commentaries) ? body.commentaries : [],
    status: body?.status ?? null,
  };
}
