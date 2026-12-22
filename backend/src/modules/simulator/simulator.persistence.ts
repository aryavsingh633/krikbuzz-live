import type {
  BallDelivery,
  PredictionBucket as DbPredictionBucket,
  WicketType as DbWicketType,
} from '../../generated/prisma/client.js';
import type {
  DeliveryInput,
  DismissalType,
  PredictionBucket,
  ProcessedDelivery,
  WicketInput,
} from '../scoring/index.js';
import { SMALLINT_MAX } from './simulator.config.js';

export function assertSmallInt(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 0 || value > SMALLINT_MAX) {
    throw new Error(`${label} (${value}) exceeds PostgreSQL SMALLINT range (0..${SMALLINT_MAX})`);
  }
  return value;
}

export function toDbPredictionBucket(bucket: PredictionBucket | null): DbPredictionBucket | null {
  if (bucket === null) return null;
  switch (bucket) {
    case '0-5':
      return 'BUCKET_0_5';
    case '6-10':
      return 'BUCKET_6_10';
    case '11+':
      return 'BUCKET_11P';
  }
}

export function fromDbPredictionBucket(bucket: DbPredictionBucket | null): PredictionBucket | null {
  if (bucket === null) return null;
  switch (bucket) {
    case 'BUCKET_0_5':
      return '0-5';
    case 'BUCKET_6_10':
      return '6-10';
    case 'BUCKET_11P':
      return '11+';
  }
}

/**
 * Maps a validated Phase 3 ProcessedDelivery + raw completedRuns/incomingBatterId into a
 * lossless PostgreSQL BallDelivery create payload (checked against SMALLINT bounds).
 */
export function toBallDeliveryCreateData(params: {
  matchId: string;
  matchCycleId: string;
  inningsId: string;
  seq: bigint;
  delivery: ProcessedDelivery;
  completedRuns: number;
  incomingBatterId: string | null;
}) {
  const { delivery } = params;
  return {
    matchId: params.matchId,
    matchCycleId: params.matchCycleId,
    inningsId: params.inningsId,
    seq: params.seq,
    inningsNumber: assertSmallInt(delivery.inningsNumber, 'inningsNumber'),
    overNumber: assertSmallInt(delivery.overNumber, 'overNumber'),
    legalBallInOver: assertSmallInt(delivery.legalBallInOver, 'legalBallInOver'),
    deliveryIndexInOver: assertSmallInt(delivery.deliveryIndexInOver, 'deliveryIndexInOver'),
    isLegal: delivery.isLegal,
    batterId: delivery.batterId,
    nonStrikerId: delivery.nonStrikerId,
    bowlerId: delivery.bowlerId,
    battingRuns: assertSmallInt(delivery.battingRuns, 'battingRuns'),
    extraType: delivery.extraType,
    extraRuns: assertSmallInt(delivery.extras.total, 'extraRuns'),
    wideRuns: assertSmallInt(delivery.extras.wideRuns, 'wideRuns'),
    noBallRuns: assertSmallInt(delivery.extras.noBallPenalty, 'noBallRuns'),
    byeRuns: assertSmallInt(delivery.extras.byeRuns, 'byeRuns'),
    legByeRuns: assertSmallInt(delivery.extras.legByeRuns, 'legByeRuns'),
    totalRuns: assertSmallInt(delivery.totalRuns, 'totalRuns'),
    isBoundary: delivery.isBoundary,
    completedRuns: assertSmallInt(params.completedRuns, 'completedRuns'),
    isWicket: delivery.isWicket,
    wicketType: delivery.wicketType as DbWicketType | null,
    dismissedPlayerId: delivery.dismissedPlayerId,
    incomingBatterId: params.incomingBatterId,
    scoreRunsAfter: delivery.scoreRunsAfter,
    scoreWicketsAfter: assertSmallInt(delivery.scoreWicketsAfter, 'scoreWicketsAfter'),
    legalBallsAfter: delivery.legalBallsAfter,
    eventCode: delivery.eventCode.slice(0, 16),
    description: delivery.description.slice(0, 180),
  };
}

/**
 * Reconstructs a lossless Phase 3 DeliveryInput from a persisted BallDelivery row.
 * Uses the Phase 4 split extra columns, isBoundary, completedRuns, and incomingBatterId
 * so replay produces bit-for-bit identical InningsState without guessing.
 */
export function fromBallDeliveryRow(row: BallDelivery): DeliveryInput {
  let wicket: WicketInput | undefined;
  if (row.isWicket && row.wicketType) {
    const type = row.wicketType as DismissalType;
    if (type === 'RUN_OUT') {
      const dismissedRole =
        row.dismissedPlayerId === row.nonStrikerId ? 'NON_STRIKER' : 'STRIKER';
      wicket = { type: 'RUN_OUT', dismissedRole };
    } else {
      wicket = { type, dismissedRole: 'STRIKER' };
    }
  }

  const incomingBatterId = row.incomingBatterId ?? undefined;

  switch (row.extraType) {
    case 'NONE':
      return {
        extraType: 'NONE',
        bowlerId: row.bowlerId,
        battingRuns: row.battingRuns,
        isBoundary: row.isBoundary,
        completedRuns: row.completedRuns,
        wicket,
        incomingBatterId,
        seq: row.seq,
      };
    case 'WIDE':
      return {
        extraType: 'WIDE',
        bowlerId: row.bowlerId,
        additionalRuns: Math.max(0, row.wideRuns - 1),
        isBoundary: row.isBoundary,
        completedRuns: row.completedRuns,
        wicket,
        incomingBatterId,
        seq: row.seq,
      };
    case 'NO_BALL':
      return {
        extraType: 'NO_BALL',
        bowlerId: row.bowlerId,
        battingRuns: row.battingRuns,
        byeRuns: row.byeRuns,
        legByeRuns: row.legByeRuns,
        isBoundary: row.isBoundary,
        completedRuns: row.completedRuns,
        wicket,
        incomingBatterId,
        seq: row.seq,
      };
    case 'BYE':
      return {
        extraType: 'BYE',
        bowlerId: row.bowlerId,
        extraRuns: row.byeRuns,
        isBoundary: row.isBoundary,
        completedRuns: row.completedRuns,
        wicket,
        incomingBatterId,
        seq: row.seq,
      };
    case 'LEG_BYE':
      return {
        extraType: 'LEG_BYE',
        bowlerId: row.bowlerId,
        extraRuns: row.legByeRuns,
        isBoundary: row.isBoundary,
        completedRuns: row.completedRuns,
        wicket,
        incomingBatterId,
        seq: row.seq,
      };
  }
}
