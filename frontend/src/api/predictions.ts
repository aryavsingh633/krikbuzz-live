export type PredictionBucket = '0-5' | '6-10' | '11+';
export type LeaderboardScope = 'all' | 'cycle';

export const PREDICTION_BUCKETS: readonly PredictionBucket[] = ['0-5', '6-10', '11+'];

export interface PredictionRecord {
  id: string;
  matchId: string;
  cycleNumber: number;
  innings: number;
  over: number;
  bucket: PredictionBucket;
  actualBucket: PredictionBucket | null;
  actualRuns: number | null;
  status: 'PENDING' | 'SETTLED' | 'VOIDED';
  pointsAwarded: number | null;
  createdAt: string;
  settledAt: string | null;
}

export interface EligiblePredictionWindow {
  cycleNumber: number;
  innings: number;
  over: number;
  status: 'OPEN';
}

export interface MyPredictionsResponse {
  matchId: string;
  cycleNumber: number;
  currentInnings: number | null;
  currentOver: number | null;
  currentOverLocked: boolean;
  eligible: EligiblePredictionWindow | null;
  existingForEligible: PredictionRecord | null;
  predictions: PredictionRecord[];
}

export interface LeaderboardEntry {
  rank: number;
  userId: string;
  name: string;
  points: number;
  exactHits: number;
  adjacentHits: number;
  settledPredictions: number;
}

export interface LeaderboardResponse {
  matchId: string;
  scope: LeaderboardScope;
  cycleNumber: number | null;
  total: number;
  leaderboard: LeaderboardEntry[];
}

export class PredictionApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = 'PredictionApiError';
  }
}

/**
 * Pure guard preventing a stale in-flight leaderboard/prediction HTTP response from
 * overwriting newer state requested after a scope switch or WS invalidation event.
 */
export function shouldAcceptRequest(requestId: number, latestRequestId: number): boolean {
  return requestId === latestRequestId;
}

export function formatPointsLabel(status: PredictionRecord['status'], points: number | null): string {
  if (status === 'PENDING') return 'Pending';
  if (status === 'VOIDED') return 'Voided (0 pts)';
  return `${points ?? 0} pts`;
}

// Wrapper ensures globalThis.fetch is never invoked with an invalid `this` receiver in browsers.
const defaultFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);

export async function submitPredictionRequest(
  matchId: string,
  token: string,
  payload: {
    innings: number;
    over: number;
    bucket: PredictionBucket;
    expectedCycleNumber?: number;
  },
  fetchFn: typeof fetch = defaultFetch,
  signal?: AbortSignal,
): Promise<PredictionRecord> {
  const runFetch = fetchFn;
  const res = await runFetch(`/api/matches/${encodeURIComponent(matchId)}/predictions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
    signal,
  });
  const body = (await res.json().catch(() => null)) as
    | { prediction?: PredictionRecord; error?: string; code?: string }
    | null;
  if (!res.ok || !body?.prediction) {
    throw new PredictionApiError(
      res.status,
      body?.error ?? `Prediction failed (HTTP ${res.status})`,
      body?.code ?? `HTTP_${res.status}`,
    );
  }
  return body.prediction;
}

export async function fetchMyPredictionsRequest(
  matchId: string,
  token: string,
  fetchFn: typeof fetch = defaultFetch,
  signal?: AbortSignal,
): Promise<MyPredictionsResponse> {
  const runFetch = fetchFn;
  const res = await runFetch(`/api/matches/${encodeURIComponent(matchId)}/predictions/me?limit=10`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
    signal,
  });
  const body = (await res.json().catch(() => null)) as
    | (MyPredictionsResponse & { error?: string; code?: string })
    | null;
  if (!res.ok || !body || !Array.isArray(body.predictions)) {
    throw new PredictionApiError(
      res.status,
      body?.error ?? `Failed to load predictions (HTTP ${res.status})`,
      body?.code ?? `HTTP_${res.status}`,
    );
  }
  return body;
}

export async function fetchLeaderboardRequest(
  matchId: string,
  scope: LeaderboardScope,
  fetchFn: typeof fetch = defaultFetch,
  signal?: AbortSignal,
): Promise<LeaderboardResponse> {
  const runFetch = fetchFn;
  const res = await runFetch(
    `/api/matches/${encodeURIComponent(matchId)}/leaderboard?scope=${scope}&limit=50`,
    { cache: 'no-store', signal },
  );
  const body = (await res.json().catch(() => null)) as
    | (LeaderboardResponse & { error?: string; code?: string })
    | null;
  if (!res.ok || !body || !Array.isArray(body.leaderboard)) {
    throw new PredictionApiError(
      res.status,
      body?.error ?? `Failed to load leaderboard (HTTP ${res.status})`,
      body?.code ?? `HTTP_${res.status}`,
    );
  }
  return body;
}
