import { ScoringError } from './scoring.errors.js';

function assertFiniteNonNegative(value: number, label: string): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new ScoringError(
      'INVALID_STATE',
      `${label} must be a finite non-negative number (received ${String(value)})`,
    );
  }
}

/** Rounds a defined rate at the presentation/serialization boundary only (never intermediate math). */
export function roundRate(value: number | null, decimals = 2): number | null {
  if (value === null) return null;
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

/**
 * Current Run Rate (unrounded): (totalRuns * legalBallsPerOver) / legalBalls.
 * Returns null when legalBalls is 0 so callers never receive NaN or Infinity.
 */
export function calculateCurrentRunRate(
  totalRuns: number,
  legalBalls: number,
  legalBallsPerOver = 6,
): number | null {
  assertFiniteNonNegative(totalRuns, 'totalRuns');
  assertFiniteNonNegative(legalBalls, 'legalBalls');
  assertFiniteNonNegative(legalBallsPerOver, 'legalBallsPerOver');
  if (legalBalls === 0 || legalBallsPerOver === 0) return null;
  return (totalRuns * legalBallsPerOver) / legalBalls;
}

export function getRunsRequiredToWin(totalRuns: number, targetRuns: number | null): number | null {
  assertFiniteNonNegative(totalRuns, 'totalRuns');
  if (targetRuns === null) return null;
  assertFiniteNonNegative(targetRuns, 'targetRuns');
  return Math.max(0, targetRuns - totalRuns);
}

/**
 * Required Run Rate (unrounded) for a chase innings.
 * Returns 0 when target is already achieved, and null when there is no target or no balls left.
 */
export function calculateRequiredRunRate(
  totalRuns: number,
  targetRuns: number | null,
  remainingLegalBalls: number,
  legalBallsPerOver = 6,
): number | null {
  const runsNeeded = getRunsRequiredToWin(totalRuns, targetRuns);
  if (runsNeeded === null) return null;
  assertFiniteNonNegative(remainingLegalBalls, 'remainingLegalBalls');
  if (runsNeeded === 0) return 0;
  if (remainingLegalBalls === 0 || legalBallsPerOver === 0) return null;
  return (runsNeeded * legalBallsPerOver) / remainingLegalBalls;
}

/** Batter strike rate (unrounded): (runs * 100) / ballsFaced. Returns null when ballsFaced === 0. */
export function calculateStrikeRate(runs: number, ballsFaced: number): number | null {
  assertFiniteNonNegative(runs, 'runs');
  assertFiniteNonNegative(ballsFaced, 'ballsFaced');
  if (ballsFaced === 0) return null;
  return (runs * 100) / ballsFaced;
}

/** Bowler economy rate (unrounded): (runsConceded * legalBallsPerOver) / legalBalls. */
export function calculateEconomyRate(
  runsConceded: number,
  legalBalls: number,
  legalBallsPerOver = 6,
): number | null {
  assertFiniteNonNegative(runsConceded, 'runsConceded');
  assertFiniteNonNegative(legalBalls, 'legalBalls');
  assertFiniteNonNegative(legalBallsPerOver, 'legalBallsPerOver');
  if (legalBalls === 0 || legalBallsPerOver === 0) return null;
  return (runsConceded * legalBallsPerOver) / legalBalls;
}
