import type {
  LeaderboardEntry,
  PredictionBucket,
  PredictionRecord,
} from '../api/predictions';

export type PredictionOutcomeKind =
  | 'pending'
  | 'correct'
  | 'adjacent'
  | 'incorrect'
  | 'voided';

export type PredictionHistoryFilter =
  | 'all'
  | 'pending'
  | 'correct'
  | 'adjacent'
  | 'incorrect'
  | 'voided';

export interface LoadedPredictionStats {
  totalLoaded: number;
  pending: number;
  settled: number;
  correct: number;
  adjacent: number;
  incorrect: number;
  voided: number;
  pointsLoaded: number;
  /** Exact correct / settled (excludes pending & voided). Null when settled === 0. */
  accuracyPct: number | null;
}

/**
 * Classifies a prediction record strictly from server-authoritative `status` and `pointsAwarded`
 * (official rules: exact match = 10 pts, adjacent = 3 pts, non-adjacent = 0 pts, voided = 0 pts).
 */
export function classifyPredictionOutcome(record: Pick<PredictionRecord, 'status' | 'pointsAwarded'>): PredictionOutcomeKind {
  if (record.status === 'PENDING') return 'pending';
  if (record.status === 'VOIDED') return 'voided';
  if (record.pointsAwarded === 10) return 'correct';
  if (record.pointsAwarded === 3) return 'adjacent';
  return 'incorrect';
}

export function getPredictionOutcomeLabel(kind: PredictionOutcomeKind, points: number | null): string {
  switch (kind) {
    case 'pending':
      return 'Locked / Pending';
    case 'voided':
      return 'Voided (0 pts)';
    case 'correct':
      return `Correct (+${points ?? 10} pts)`;
    case 'adjacent':
      return `Adjacent (+${points ?? 3} pts)`;
    case 'incorrect':
      return `Incorrect (${points ?? 0} pts)`;
  }
}

export function filterPredictionHistory(
  predictions: ReadonlyArray<PredictionRecord>,
  filter: PredictionHistoryFilter,
): PredictionRecord[] {
  if (filter === 'all') return [...predictions];
  return predictions.filter((p) => classifyPredictionOutcome(p) === filter);
}

/**
 * Computes stats strictly over the *loaded* prediction history slice (never labeled all-time).
 * Accuracy excludes pending & voided records; returns null when settled === 0.
 */
export function computeLoadedPredictionStats(
  predictions: ReadonlyArray<PredictionRecord>,
): LoadedPredictionStats {
  let pending = 0;
  let settled = 0;
  let correct = 0;
  let adjacent = 0;
  let incorrect = 0;
  let voided = 0;
  let pointsLoaded = 0;

  for (const p of predictions) {
    const kind = classifyPredictionOutcome(p);
    if (kind === 'pending') {
      pending += 1;
    } else if (kind === 'voided') {
      voided += 1;
    } else {
      settled += 1;
      pointsLoaded += p.pointsAwarded ?? 0;
      if (kind === 'correct') correct += 1;
      else if (kind === 'adjacent') adjacent += 1;
      else incorrect += 1;
    }
  }

  return {
    totalLoaded: predictions.length,
    pending,
    settled,
    correct,
    adjacent,
    incorrect,
    voided,
    pointsLoaded,
    accuracyPct: settled > 0 ? Math.round((correct / settled) * 100) : null,
  };
}

/** Exact hit accuracy from authoritative leaderboard fields (`null` when `settledPredictions === 0`). */
export function computeLeaderboardAccuracy(entry: Pick<LeaderboardEntry, 'exactHits' | 'settledPredictions'>): number | null {
  if (entry.settledPredictions <= 0) return null;
  return Math.round((entry.exactHits / entry.settledPredictions) * 100);
}

/**
 * Determines whether the top 3 leaderboard entries can safely render as a distinct 1-2-3 podium
 * without disguising tied ranks as unique positions.
 */
export function canRenderDistinctPodium(entries: ReadonlyArray<LeaderboardEntry>): boolean {
  if (entries.length === 0) return false;
  const top = entries.slice(0, 3);
  const rankSet = new Set(top.map((e) => e.rank));
  // If multiple top entries share the same server rank, use a tied-grid view instead of podium.
  if (rankSet.size !== top.length) return false;
  // Also guard when a 4th entry ties with the 3rd podium slot.
  if (entries.length > 3 && entries[3]!.rank === top[top.length - 1]!.rank) return false;
  return top[0]!.rank === 1;
}

export function getNextBucket(
  current: PredictionBucket | null,
  buckets: readonly PredictionBucket[],
  key: string,
): PredictionBucket | null {
  if (buckets.length === 0) return null;
  const idx = current ? buckets.indexOf(current) : -1;
  if (key === 'ArrowRight' || key === 'ArrowDown') {
    return buckets[(idx + 1) % buckets.length]!;
  }
  if (key === 'ArrowLeft' || key === 'ArrowUp') {
    return buckets[(idx - 1 + buckets.length) % buckets.length]!;
  }
  return null;
}
