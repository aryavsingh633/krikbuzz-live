import type { BallEvent, MatchScorecard, MatchSummary } from '../types/realtime';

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

export interface SimulateStepResponse {
  action: 'step';
  matchId: string;
  simEnabled: boolean;
  ball: BallEvent;
}

export async function fetchMatchesRequest(
  fetchFn: typeof fetch = defaultFetch,
  signal?: AbortSignal,
): Promise<MatchSummary[]> {
  const res = await fetchFn('/api/matches', { cache: 'no-store', signal });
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
  return body.matches;
}

export async function fetchScorecardRequest(
  matchId: string,
  fetchFn: typeof fetch = defaultFetch,
  signal?: AbortSignal,
): Promise<MatchScorecard> {
  const res = await fetchFn(`/api/matches/${encodeURIComponent(matchId)}/scorecard`, {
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
  return body;
}

export async function simulateStepRequest(
  matchId: string,
  token: string,
  fetchFn: typeof fetch = defaultFetch,
  signal?: AbortSignal,
): Promise<SimulateStepResponse> {
  const res = await fetchFn(`/api/matches/${encodeURIComponent(matchId)}/simulate`, {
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
