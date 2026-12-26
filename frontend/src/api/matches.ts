import { CACHE_SOURCE_HEADER, SYNCED_AT_HEADER } from '../lib/pwa';
import type { BallEvent, MatchAnalyticsDto, MatchScorecard, MatchSummary } from '../types/realtime';

// Wrapper ensures globalThis.fetch is never invoked with an invalid `this` receiver in browsers.
const defaultFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);

export class MatchApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = 'MatchApiError';
  }
}

export type SnapshotCacheSource = 'network' | 'cache';

export interface MatchesWithMeta {
  matches: MatchSummary[];
  syncedAt: string | null;
  source: SnapshotCacheSource;
}

export interface ScorecardWithMeta {
  scorecard: MatchScorecard;
  syncedAt: string | null;
  source: SnapshotCacheSource;
}

export interface SimulateStepResponse {
  action: 'step';
  matchId: string;
  simEnabled: boolean;
  ball: import('../types/realtime').BallEvent;
}

export interface RestartMatchCycleResponse {
  action: 'restart';
  matchId: string;
  simEnabled: boolean;
  cycleNumber: number;
  battingTeamCode: string;
  bowlingTeamCode: string;
  lastSeq: number;
}

function readCacheSource(res: Response): SnapshotCacheSource {
  return res.headers?.get(CACHE_SOURCE_HEADER) === 'cache' ? 'cache' : 'network';
}

function readSyncedAt(res: Response): string | null {
  return res.headers?.get(SYNCED_AT_HEADER) ?? null;
}

export async function fetchMatchesWithMetaRequest(
  fetchFn: typeof fetch = defaultFetch,
  signal?: AbortSignal,
): Promise<MatchesWithMeta> {
  const runFetch = fetchFn;
  const res = await runFetch('/api/matches', { cache: 'no-store', signal });
  const body = (await res.json().catch(() => null)) as
    | { matches?: MatchSummary[]; error?: string; code?: string }
    | null;
  if (!res.ok || !Array.isArray(body?.matches)) {
    throw new MatchApiError(
      res.status,
      body?.error ?? `Failed to load matches (HTTP ${res.status})`,
      body?.code ?? `HTTP_${res.status}`,
    );
  }
  return {
    matches: body.matches,
    syncedAt: readSyncedAt(res),
    source: readCacheSource(res),
  };
}

export async function fetchMatchesRequest(
  fetchFn: typeof fetch = defaultFetch,
  signal?: AbortSignal,
): Promise<MatchSummary[]> {
  const { matches } = await fetchMatchesWithMetaRequest(fetchFn, signal);
  return matches;
}

export async function fetchScorecardWithMetaRequest(
  matchId: string,
  fetchFn: typeof fetch = defaultFetch,
  signal?: AbortSignal,
): Promise<ScorecardWithMeta> {
  const runFetch = fetchFn;
  const res = await runFetch(`/api/matches/${encodeURIComponent(matchId)}/scorecard`, {
    cache: 'no-store',
    signal,
  });
  const body = (await res.json().catch(() => null)) as
    | (MatchScorecard & { error?: string; code?: string })
    | null;
  if (!res.ok || !body || !Array.isArray(body.innings)) {
    throw new MatchApiError(
      res.status,
      body?.error ?? `Failed to load scorecard (HTTP ${res.status})`,
      body?.code ?? `HTTP_${res.status}`,
    );
  }
  return {
    scorecard: body,
    syncedAt: readSyncedAt(res),
    source: readCacheSource(res),
  };
}

export async function fetchScorecardRequest(
  matchId: string,
  fetchFn: typeof fetch = defaultFetch,
  signal?: AbortSignal,
): Promise<MatchScorecard> {
  const { scorecard } = await fetchScorecardWithMetaRequest(matchId, fetchFn, signal);
  return scorecard;
}

export async function fetchMatchAnalyticsRequest(
  matchId: string,
  cycleNumber?: number,
  fetchFn: typeof fetch = defaultFetch,
  signal?: AbortSignal,
): Promise<MatchAnalyticsDto> {
  const runFetch = fetchFn;
  const query =
    cycleNumber !== undefined ? `?cycle=${encodeURIComponent(String(cycleNumber))}` : '';
  const res = await runFetch(`/api/matches/${encodeURIComponent(matchId)}/analytics${query}`, {
    cache: 'no-store',
    signal,
  });
  const body = (await res.json().catch(() => null)) as
    | (MatchAnalyticsDto & { error?: string; code?: string })
    | null;
  if (!res.ok || !body || !Array.isArray(body.innings)) {
    throw new MatchApiError(
      res.status,
      body?.error ?? `Failed to load analytics (HTTP ${res.status})`,
      body?.code ?? `HTTP_${res.status}`,
    );
  }
  return body;
}

export async function fetchRecentBallsRequest(
  matchId: string,
  sinceSeq: number,
  fetchFn: typeof fetch = defaultFetch,
  signal?: AbortSignal,
): Promise<BallEvent[]> {
  const safeSince = Number.isSafeInteger(sinceSeq) && sinceSeq >= 0 ? sinceSeq : 0;
  const runFetch = fetchFn;
  const res = await runFetch(
    `/api/matches/${encodeURIComponent(matchId)}/balls?since=${encodeURIComponent(String(safeSince))}`,
    { cache: 'no-store', signal },
  );
  const body = (await res.json().catch(() => null)) as
    | { balls?: BallEvent[]; error?: string; code?: string }
    | null;
  if (!res.ok || !Array.isArray(body?.balls)) {
    throw new MatchApiError(
      res.status,
      body?.error ?? `Failed to load recent deliveries (HTTP ${res.status})`,
      body?.code ?? `HTTP_${res.status}`,
    );
  }
  return body.balls;
}

export async function simulateStepRequest(
  matchId: string,
  token: string,
  fetchFn: typeof fetch = defaultFetch,
  signal?: AbortSignal,
): Promise<SimulateStepResponse> {
  const runFetch = fetchFn;
  const res = await runFetch(`/api/matches/${encodeURIComponent(matchId)}/simulate`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ action: 'step' }),
    signal,
  });
  const body = (await res.json().catch(() => null)) as
    | (SimulateStepResponse & { error?: string; code?: string })
    | null;
  if (!res.ok || !body?.ball) {
    throw new MatchApiError(
      res.status,
      body?.error ?? `Simulation step failed (HTTP ${res.status})`,
      body?.code ?? `HTTP_${res.status}`,
    );
  }
  return body;
}

export async function restartMatchCycleRequest(
  matchId: string,
  token: string,
  fetchFn: typeof fetch = defaultFetch,
  signal?: AbortSignal,
): Promise<RestartMatchCycleResponse> {
  const runFetch = fetchFn;
  const res = await runFetch(`/api/matches/${encodeURIComponent(matchId)}/simulate`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ action: 'restart' }),
    signal,
  });
  const body = (await res.json().catch(() => null)) as
    | (RestartMatchCycleResponse & { error?: string; code?: string })
    | null;
  if (!res.ok || body?.action !== 'restart') {
    throw new MatchApiError(
      res.status,
      body?.error ?? `Match restart failed (HTTP ${res.status})`,
      body?.code ?? `HTTP_${res.status}`,
    );
  }
  return body;
}
