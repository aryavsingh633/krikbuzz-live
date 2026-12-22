import type { PredictionBucket } from '../scoring/index.js';

export type PredictionStatusDto = 'PENDING' | 'SETTLED' | 'VOIDED';

export interface PredictionDto {
  id: string;
  matchId: string;
  cycleNumber: number;
  innings: number;
  over: number;
  bucket: PredictionBucket;
  actualBucket: PredictionBucket | null;
  actualRuns: number | null;
  status: PredictionStatusDto;
  pointsAwarded: number | null;
  createdAt: string;
  settledAt: string | null;
}

export interface EligiblePredictionWindowDto {
  cycleNumber: number;
  innings: number;
  over: number;
  status: 'OPEN';
}

export interface MyPredictionsResponseDto {
  matchId: string;
  cycleNumber: number;
  currentInnings: number | null;
  currentOver: number | null;
  currentOverLocked: boolean;
  eligible: EligiblePredictionWindowDto | null;
  existingForEligible: PredictionDto | null;
  predictions: PredictionDto[];
}

export interface SubmitPredictionInput {
  innings: 1 | 2;
  over: number;
  bucket: PredictionBucket;
  /** Optional backward-compatible guard so stale browser tabs cannot predict into a new cycle. */
  expectedCycleNumber?: number;
}
