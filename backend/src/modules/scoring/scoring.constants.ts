import type { DismissalType, MatchFormatConfig, PredictionBucket } from './scoring.types.js';

export const T20_FORMAT_CONFIG: MatchFormatConfig = Object.freeze({
  maxOvers: 20,
  maxWickets: 10,
  legalBallsPerOver: 6,
  maxOversPerBowler: 4,
});

export const PREDICTION_BUCKETS: readonly PredictionBucket[] = Object.freeze([
  '0-5',
  '6-10',
  '11+',
]);

/** Dismissals credited to the bowler (run-outs never credit the bowler). */
export const BOWLER_CREDITED_DISMISSALS: ReadonlySet<DismissalType> = new Set<DismissalType>([
  'BOWLED',
  'CAUGHT',
  'LBW',
  'STUMPED',
  'HIT_WICKET',
]);

/** Dismissals permitted on a fair delivery (when NOT a free hit). */
export const FAIR_DELIVERY_DISMISSALS: ReadonlySet<DismissalType> = new Set<DismissalType>([
  'BOWLED',
  'CAUGHT',
  'LBW',
  'RUN_OUT',
  'STUMPED',
  'HIT_WICKET',
]);

/** MCC Laws: on a wide ball only stumped and run-out are permitted (not bowled/caught/LBW/hit wicket). */
export const WIDE_DISMISSALS: ReadonlySet<DismissalType> = new Set<DismissalType>([
  'STUMPED',
  'RUN_OUT',
]);

/** On a no-ball, bye, leg-bye, or free hit only run-out is permitted in our supported dismissal set. */
export const RUN_OUT_ONLY_DISMISSALS: ReadonlySet<DismissalType> = new Set<DismissalType>([
  'RUN_OUT',
]);
