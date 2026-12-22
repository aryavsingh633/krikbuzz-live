import { getPredictionBucket, type PredictionBucket } from '../scoring/index.js';

export const ORDERED_PREDICTION_BUCKETS: readonly PredictionBucket[] = Object.freeze([
  '0-5',
  '6-10',
  '11+',
]);

const BUCKET_INDEX_MAP: Readonly<Record<string, number>> = Object.freeze({
  '0-5': 0,
  '6-10': 1,
  '11+': 2,
});

/**
 * Pure deterministic prediction bucket scoring (official competition rules):
 * - Exact bucket match  -> 10 points
 * - Adjacent bucket     ->  3 points
 * - Non-adjacent bucket ->  0 points
 *
 * Throws explicit error on invalid runtime bucket strings instead of silently awarding 0.
 */
export function scorePredictionBucket(
  predicted: PredictionBucket,
  actual: PredictionBucket,
): 10 | 3 | 0 {
  const predIdx = BUCKET_INDEX_MAP[predicted];
  const actualIdx = BUCKET_INDEX_MAP[actual];
  if (predIdx === undefined) {
    throw new Error(`Invalid predicted bucket: "${String(predicted)}"`);
  }
  if (actualIdx === undefined) {
    throw new Error(`Invalid actual bucket: "${String(actual)}"`);
  }
  const diff = Math.abs(predIdx - actualIdx);
  if (diff === 0) return 10;
  if (diff === 1) return 3;
  return 0;
}

/**
 * Scores a fan prediction directly against an authoritative over run total (which includes
 * batting runs, wides, no-ball penalties, byes, and leg-byes) via the canonical scoring
 * engine's `getPredictionBucket`.
 */
export function scorePredictionFromRuns(
  predicted: PredictionBucket,
  actualTotalRuns: number,
): { actualBucket: PredictionBucket; pointsAwarded: 10 | 3 | 0 } {
  const actualBucket = getPredictionBucket(actualTotalRuns);
  return {
    actualBucket,
    pointsAwarded: scorePredictionBucket(predicted, actualBucket),
  };
}
