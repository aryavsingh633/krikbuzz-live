import {
  FAIR_DELIVERY_DISMISSALS,
  RUN_OUT_ONLY_DISMISSALS,
  WIDE_DISMISSALS,
} from './scoring.constants.js';
import { ScoringError } from './scoring.errors.js';
import { toSafeSeqNumber } from './scoring.overs.js';
import type { DeliveryInput, InningsState, TeamRoster } from './scoring.types.js';

export function assertNonNegativeInt(
  value: unknown,
  label: string,
  code: 'INVALID_DELIVERY' | 'INVALID_EXTRAS' | 'INVALID_STATE' = 'INVALID_DELIVERY',
): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    !Number.isSafeInteger(value) ||
    value < 0
  ) {
    throw new ScoringError(
      code,
      `${label} must be a non-negative safe integer (received ${String(value)})`,
    );
  }
  return value;
}

export function validateTeamRoster(roster: TeamRoster, label: string): void {
  if (!roster.id || !roster.code || roster.players.length < 2) {
    throw new ScoringError('INVALID_STATE', `${label} must have an id, code, and at least 2 players`);
  }
  const seenIds = new Set<string>();
  const seenOrders = new Set<number>();
  for (const player of roster.players) {
    if (!player.id || !player.name) {
      throw new ScoringError('INVALID_STATE', `${label} contains a player with missing id or name`);
    }
    if (seenIds.has(player.id)) {
      throw new ScoringError('INVALID_STATE', `${label} contains duplicate player id "${player.id}"`);
    }
    if (!Number.isInteger(player.battingOrder) || player.battingOrder < 1) {
      throw new ScoringError(
        'INVALID_STATE',
        `${label} player "${player.id}" has invalid battingOrder ${String(player.battingOrder)}`,
      );
    }
    if (seenOrders.has(player.battingOrder)) {
      throw new ScoringError(
        'INVALID_STATE',
        `${label} contains duplicate battingOrder ${player.battingOrder}`,
      );
    }
    seenIds.add(player.id);
    seenOrders.add(player.battingOrder);
  }
}

export function validateInningsReadyForDelivery(state: InningsState): void {
  if (state.status !== 'LIVE') {
    throw new ScoringError(
      'INNINGS_ALREADY_COMPLETED',
      `Innings ${state.inningsNumber} is already completed (${state.endReason ?? 'UNKNOWN'})`,
    );
  }
  if (!state.strikerId || !state.nonStrikerId) {
    throw new ScoringError('INVALID_STATE', 'Both striker and non-striker must be set');
  }
  if (state.strikerId === state.nonStrikerId) {
    throw new ScoringError('INVALID_STATE', 'Striker and non-striker must be distinct players');
  }
  const striker = state.batters[state.strikerId];
  const nonStriker = state.batters[state.nonStrikerId];
  if (!striker || !nonStriker) {
    throw new ScoringError('INVALID_PLAYER', 'Active crease batters must belong to the batting team');
  }
  if (striker.status === 'OUT' || nonStriker.status === 'OUT') {
    throw new ScoringError('INVALID_PLAYER', 'A dismissed batter cannot continue batting');
  }
}

export function validateBowlerForDelivery(state: InningsState, bowlerId: string): void {
  const bowler = state.bowlers[bowlerId];
  if (!bowler) {
    throw new ScoringError('INVALID_BOWLER', `Bowler "${bowlerId}" does not belong to bowling team`);
  }
  const rosterPlayer = state.bowlingTeam.players.find((p) => p.id === bowlerId);
  if (!rosterPlayer || !rosterPlayer.canBowl) {
    throw new ScoringError('INVALID_BOWLER', `Player "${bowlerId}" is not eligible to bowl`);
  }

  const maxLegalBalls = state.config.maxOversPerBowler * state.config.legalBallsPerOver;
  if (bowler.legalBalls >= maxLegalBalls) {
    throw new ScoringError(
      'BOWLER_QUOTA_EXCEEDED',
      `Bowler "${bowler.name}" has reached the maximum allocation of ${state.config.maxOversPerBowler} overs`,
    );
  }

  if (state.currentOver.deliveryCount === 0) {
    if (state.previousBowlerId === bowlerId) {
      throw new ScoringError(
        'CONSECUTIVE_OVER_NOT_ALLOWED',
        `Bowler "${bowler.name}" cannot bowl consecutive overs`,
      );
    }
  } else if (state.currentOver.bowlerId !== bowlerId) {
    throw new ScoringError(
      'INVALID_BOWLER',
      'Cannot change bowler in the middle of an over',
    );
  }
}

export interface NormalizedDelivery {
  isLegal: boolean;
  battingRuns: number;
  wideRuns: number;
  noBallPenalty: number;
  byeRuns: number;
  legByeRuns: number;
  totalExtras: number;
  totalRuns: number;
  bowlerRunsConceded: number;
  isBoundary: boolean;
  completedRuns: number;
  countsAsBallFaced: boolean;
  bowlerCreditedRuns: number;
}

export function validateAndNormalizeDelivery(
  state: InningsState,
  delivery: DeliveryInput,
): NormalizedDelivery {
  validateInningsReadyForDelivery(state);

  if (!delivery || typeof delivery !== 'object' || Array.isArray(delivery)) {
    throw new ScoringError('INVALID_DELIVERY', 'Delivery input must be an object');
  }

  if (typeof delivery.bowlerId !== 'string' || delivery.bowlerId.trim().length === 0) {
    throw new ScoringError('INVALID_BOWLER', 'bowlerId must be a non-empty string');
  }

  if (delivery.isBoundary !== undefined && typeof delivery.isBoundary !== 'boolean') {
    throw new ScoringError('INVALID_DELIVERY', 'isBoundary must be a boolean');
  }

  if (
    delivery.incomingBatterId !== undefined &&
    (typeof delivery.incomingBatterId !== 'string' || delivery.incomingBatterId.trim().length === 0)
  ) {
    throw new ScoringError('INVALID_PLAYER', 'incomingBatterId must be a non-empty string');
  }

  if (delivery.seq !== undefined) {
    if (typeof delivery.seq !== 'bigint' || delivery.seq < 1n) {
      throw new ScoringError('SEQUENCE_ERROR', 'Delivery seq must be a positive bigint');
    }
    toSafeSeqNumber(delivery.seq);
    if (state.lastSeq !== null && delivery.seq <= state.lastSeq) {
      throw new ScoringError(
        'SEQUENCE_ERROR',
        `Delivery seq ${delivery.seq.toString()} must be greater than lastSeq ${state.lastSeq.toString()}`,
      );
    }
  }

  validateBowlerForDelivery(state, delivery.bowlerId);

  const isBoundary = delivery.isBoundary ?? false;
  let normalized: NormalizedDelivery;

  switch (delivery.extraType) {
    case 'NONE': {
      const battingRuns = assertNonNegativeInt(delivery.battingRuns, 'battingRuns');
      if (isBoundary && battingRuns !== 4 && battingRuns !== 6) {
        throw new ScoringError(
          'INVALID_DELIVERY',
          `Boundary on fair delivery requires battingRuns of 4 or 6 (received ${battingRuns})`,
        );
      }
      const defaultCompleted = isBoundary ? 0 : battingRuns;
      const completedRuns =
        delivery.completedRuns === undefined
          ? defaultCompleted
          : assertNonNegativeInt(delivery.completedRuns, 'completedRuns');
      normalized = {
        isLegal: true,
        battingRuns,
        wideRuns: 0,
        noBallPenalty: 0,
        byeRuns: 0,
        legByeRuns: 0,
        totalExtras: 0,
        totalRuns: battingRuns,
        bowlerRunsConceded: battingRuns,
        isBoundary,
        completedRuns,
        countsAsBallFaced: true,
        bowlerCreditedRuns: battingRuns,
      };
      break;
    }

    case 'WIDE': {
      const additionalRuns =
        delivery.additionalRuns === undefined
          ? 0
          : assertNonNegativeInt(delivery.additionalRuns, 'additionalRuns', 'INVALID_EXTRAS');
      if (isBoundary && additionalRuns !== 4) {
        throw new ScoringError(
          'INVALID_EXTRAS',
          `Wide boundary requires additionalRuns of 4 (received ${additionalRuns})`,
        );
      }
      const wideRuns = 1 + additionalRuns;
      const defaultCompleted = isBoundary ? 0 : additionalRuns;
      const completedRuns =
        delivery.completedRuns === undefined
          ? defaultCompleted
          : assertNonNegativeInt(delivery.completedRuns, 'completedRuns');
      normalized = {
        isLegal: false,
        battingRuns: 0,
        wideRuns,
        noBallPenalty: 0,
        byeRuns: 0,
        legByeRuns: 0,
        totalExtras: wideRuns,
        totalRuns: wideRuns,
        bowlerRunsConceded: wideRuns,
        isBoundary,
        completedRuns,
        countsAsBallFaced: false,
        bowlerCreditedRuns: wideRuns,
      };
      break;
    }

    case 'NO_BALL': {
      const battingRuns =
        delivery.battingRuns === undefined
          ? 0
          : assertNonNegativeInt(delivery.battingRuns, 'battingRuns');
      const byeRuns =
        delivery.byeRuns === undefined
          ? 0
          : assertNonNegativeInt(delivery.byeRuns, 'byeRuns', 'INVALID_EXTRAS');
      const legByeRuns =
        delivery.legByeRuns === undefined
          ? 0
          : assertNonNegativeInt(delivery.legByeRuns, 'legByeRuns', 'INVALID_EXTRAS');

      if (byeRuns > 0 && legByeRuns > 0) {
        throw new ScoringError(
          'INVALID_EXTRAS',
          'A no-ball cannot simultaneously record both byes and leg-byes',
        );
      }
      if (battingRuns > 0 && (byeRuns > 0 || legByeRuns > 0)) {
        throw new ScoringError(
          'INVALID_EXTRAS',
          'A no-ball cannot credit both batting runs and byes/leg-byes on the same delivery',
        );
      }
      if (
        isBoundary &&
        battingRuns !== 4 &&
        battingRuns !== 6 &&
        byeRuns !== 4 &&
        legByeRuns !== 4
      ) {
        throw new ScoringError(
          'INVALID_DELIVERY',
          'Boundary on a no-ball requires 4/6 batting runs or 4 bye/leg-bye runs',
        );
      }

      const noBallPenalty = 1;
      const totalExtras = noBallPenalty + byeRuns + legByeRuns;
      const totalRuns = battingRuns + totalExtras;
      // Byes and leg-byes off a no-ball are NOT charged to the bowler's runs conceded.
      const bowlerRunsConceded = noBallPenalty + battingRuns;
      const defaultCompleted = isBoundary ? 0 : battingRuns + byeRuns + legByeRuns;
      const completedRuns =
        delivery.completedRuns === undefined
          ? defaultCompleted
          : assertNonNegativeInt(delivery.completedRuns, 'completedRuns');

      normalized = {
        isLegal: false,
        battingRuns,
        wideRuns: 0,
        noBallPenalty,
        byeRuns,
        legByeRuns,
        totalExtras,
        totalRuns,
        bowlerRunsConceded,
        isBoundary,
        completedRuns,
        countsAsBallFaced: true,
        bowlerCreditedRuns: bowlerRunsConceded,
      };
      break;
    }

    case 'BYE':
    case 'LEG_BYE': {
      const extraRuns = assertNonNegativeInt(delivery.extraRuns, 'extraRuns', 'INVALID_EXTRAS');
      if (extraRuns < 1) {
        throw new ScoringError(
          'INVALID_EXTRAS',
          `${delivery.extraType} must have extraRuns >= 1`,
        );
      }
      if (isBoundary && extraRuns !== 4) {
        throw new ScoringError(
          'INVALID_EXTRAS',
          `Boundary on ${delivery.extraType} requires extraRuns of 4 (received ${extraRuns})`,
        );
      }
      const byeRuns = delivery.extraType === 'BYE' ? extraRuns : 0;
      const legByeRuns = delivery.extraType === 'LEG_BYE' ? extraRuns : 0;
      const defaultCompleted = isBoundary ? 0 : extraRuns;
      const completedRuns =
        delivery.completedRuns === undefined
          ? defaultCompleted
          : assertNonNegativeInt(delivery.completedRuns, 'completedRuns');

      normalized = {
        isLegal: true,
        battingRuns: 0,
        wideRuns: 0,
        noBallPenalty: 0,
        byeRuns,
        legByeRuns,
        totalExtras: extraRuns,
        totalRuns: extraRuns,
        // Byes and leg-byes never count against the bowler's runs conceded or break a maiden.
        bowlerRunsConceded: 0,
        isBoundary,
        completedRuns,
        countsAsBallFaced: true,
        bowlerCreditedRuns: 0,
      };
      break;
    }

    default:
      throw new ScoringError('INVALID_EXTRAS', 'Unsupported extraType');
  }

  // Reject unexpected incomingBatterId when no wicket falls so callers cannot pass stale players.
  if (!delivery.wicket && delivery.incomingBatterId !== undefined) {
    throw new ScoringError(
      'INVALID_PLAYER',
      'incomingBatterId must not be provided when no wicket falls',
    );
  }

  // MCC Law 16.6.1: when 1 run is needed to win, an automatic WIDE or NO_BALL penalty ends
  // the match instantly — no additional runs or wickets can occur on that delivery.
  if (
    state.inningsNumber === 2 &&
    state.targetRuns !== null &&
    (delivery.extraType === 'WIDE' || delivery.extraType === 'NO_BALL') &&
    state.totalRuns + 1 >= state.targetRuns
  ) {
    if (normalized.totalRuns > 1 || delivery.wicket) {
      throw new ScoringError(
        'INVALID_DELIVERY',
        `Automatic ${delivery.extraType} penalty already wins the match; no additional runs or wickets can count (MCC Law 16.6)`,
      );
    }
  }

  // Validate wicket rules against runtime shapes, delivery type, free-hit restrictions, and MCC Law 16.6.
  if (delivery.wicket !== undefined) {
    if (
      typeof delivery.wicket !== 'object' ||
      delivery.wicket === null ||
      Array.isArray(delivery.wicket)
    ) {
      throw new ScoringError('INVALID_DISMISSAL', 'wicket must be an object');
    }

    const { type, dismissedRole } = delivery.wicket;
    if (dismissedRole !== 'STRIKER' && dismissedRole !== 'NON_STRIKER') {
      throw new ScoringError(
        'INVALID_DISMISSAL',
        `Invalid dismissedRole "${String(dismissedRole)}" (expected STRIKER or NON_STRIKER)`,
      );
    }
    if (typeof type !== 'string') {
      throw new ScoringError('INVALID_DISMISSAL', 'wicket type must be a string');
    }
    if (dismissedRole === 'NON_STRIKER' && type !== 'RUN_OUT') {
      throw new ScoringError(
        'INVALID_DISMISSAL',
        `Dismissal type ${type} cannot dismiss the non-striker`,
      );
    }

    if (state.freeHit && !RUN_OUT_ONLY_DISMISSALS.has(type)) {
      throw new ScoringError(
        'FREE_HIT_RESTRICTION',
        `Dismissal type ${type} is not permitted on a free hit (only RUN_OUT allowed)`,
      );
    }

    if (delivery.extraType === 'WIDE' && !WIDE_DISMISSALS.has(type)) {
      throw new ScoringError(
        'INVALID_DISMISSAL',
        `Dismissal type ${type} is not permitted on a wide ball`,
      );
    }

    if (
      (delivery.extraType === 'NO_BALL' ||
        delivery.extraType === 'BYE' ||
        delivery.extraType === 'LEG_BYE') &&
      !RUN_OUT_ONLY_DISMISSALS.has(type)
    ) {
      throw new ScoringError(
        'INVALID_DISMISSAL',
        `Dismissal type ${type} is not permitted on a ${delivery.extraType} delivery`,
      );
    }

    if (delivery.extraType === 'NONE' && !FAIR_DELIVERY_DISMISSALS.has(type)) {
      throw new ScoringError('INVALID_DISMISSAL', `Unsupported dismissal type ${type}`);
    }

    // Dead-ball rule: non-RUN_OUT dismissals cannot simultaneously record batting runs, boundaries,
    // or extra runs beyond the single wide penalty on a stumping.
    if (type !== 'RUN_OUT') {
      if (
        normalized.battingRuns > 0 ||
        normalized.isBoundary ||
        normalized.byeRuns > 0 ||
        normalized.legByeRuns > 0
      ) {
        throw new ScoringError(
          'INVALID_DISMISSAL',
          `Cannot score batting runs, boundaries, or byes/leg-byes on a ${type} dismissal`,
        );
      }
      if (delivery.extraType === 'WIDE' && normalized.wideRuns > 1) {
        throw new ScoringError(
          'INVALID_DISMISSAL',
          'Cannot score additional wide runs on a STUMPED dismissal',
        );
      }
      // On BOWLED/LBW/STUMPED/HIT_WICKET batters cannot complete physical runs (ball is dead on dismissal).
      // CAUGHT ignores completedRuns for placement per MCC Law 18.11 (2022).
      if (type !== 'CAUGHT' && normalized.completedRuns > 0) {
        throw new ScoringError(
          'INVALID_DISMISSAL',
          `Cannot record completedRuns on a ${type} dismissal`,
        );
      }
    }

    // MCC Law 16.6.1: once the winning runs reach the target, subsequent wickets (e.g., run-out) do not count.
    if (
      state.inningsNumber === 2 &&
      state.targetRuns !== null &&
      state.totalRuns + normalized.totalRuns >= state.targetRuns
    ) {
      throw new ScoringError(
        'INVALID_DISMISSAL',
        'A wicket cannot be recorded on a delivery that already achieves the chase target (MCC Law 16.6)',
      );
    }
  }

  return normalized;
}
