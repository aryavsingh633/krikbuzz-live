import { BOWLER_CREDITED_DISMISSALS } from './scoring.constants.js';
import { ScoringError } from './scoring.errors.js';
import { buildOverResult, checkInningsCompletion } from './scoring.innings.js';
import { formatOvers, isOverComplete } from './scoring.overs.js';
import { calculateMatchResult } from './scoring.result.js';
import type {
  ActiveOverState,
  BatterStats,
  BowlerStats,
  DeliveryInput,
  DeliveryOutcome,
  DismissalType,
  InningsState,
  MatchState,
  OverResultRecord,
  ProcessedDelivery,
} from './scoring.types.js';
import { validateAndNormalizeDelivery, type NormalizedDelivery } from './scoring.validation.js';

function formatEventCode(delivery: DeliveryInput, norm: NormalizedDelivery): string {
  const wicketSuffix = delivery.wicket ? 'W' : '';
  switch (delivery.extraType) {
    case 'NONE':
      if (delivery.wicket && norm.battingRuns === 0) return 'W';
      return `${norm.battingRuns}${wicketSuffix}`;
    case 'WIDE':
      return norm.wideRuns === 1 ? `Wd${wicketSuffix}` : `${norm.wideRuns}Wd${wicketSuffix}`;
    case 'NO_BALL': {
      const extraTag =
        norm.byeRuns > 0
          ? `${norm.byeRuns}b`
          : norm.legByeRuns > 0
            ? `${norm.legByeRuns}lb`
            : norm.battingRuns > 0
              ? `${norm.battingRuns}`
              : '';
      return `Nb${extraTag}${wicketSuffix}`;
    }
    case 'BYE':
      return `${norm.byeRuns}b${wicketSuffix}`;
    case 'LEG_BYE':
      return `${norm.legByeRuns}lb${wicketSuffix}`;
  }
}

function formatDismissalText(type: DismissalType, bowlerName: string): string {
  switch (type) {
    case 'BOWLED':
      return `b ${bowlerName}`;
    case 'CAUGHT':
      return `c&b / caught (b ${bowlerName})`;
    case 'LBW':
      return `lbw b ${bowlerName}`;
    case 'STUMPED':
      return `st b ${bowlerName}`;
    case 'HIT_WICKET':
      return `hit wkt b ${bowlerName}`;
    case 'RUN_OUT':
      return 'run out';
  }
}

function buildDescription(
  overNotation: string,
  bowlerName: string,
  batterName: string,
  delivery: DeliveryInput,
  norm: NormalizedDelivery,
  wasFreeHit: boolean,
): string {
  const prefix = `${overNotation} ${bowlerName} to ${batterName}${wasFreeHit ? ' (Free Hit)' : ''}`;
  const parts: string[] = [];

  if (delivery.extraType === 'WIDE') {
    parts.push(norm.wideRuns === 1 ? 'WIDE' : `${norm.wideRuns} WIDES`);
  } else if (delivery.extraType === 'NO_BALL') {
    parts.push('NO BALL');
    if (norm.battingRuns > 0) {
      parts.push(
        norm.isBoundary && norm.battingRuns === 6
          ? 'SIX'
          : norm.isBoundary && norm.battingRuns === 4
            ? 'FOUR'
            : `${norm.battingRuns} ${norm.battingRuns === 1 ? 'run' : 'runs'}`,
      );
    } else if (norm.byeRuns > 0) {
      parts.push(`${norm.byeRuns} ${norm.byeRuns === 1 ? 'bye' : 'byes'}`);
    } else if (norm.legByeRuns > 0) {
      parts.push(`${norm.legByeRuns} ${norm.legByeRuns === 1 ? 'leg bye' : 'leg byes'}`);
    }
  } else if (delivery.extraType === 'BYE') {
    parts.push(`${norm.byeRuns} ${norm.byeRuns === 1 ? 'bye' : 'byes'}`);
  } else if (delivery.extraType === 'LEG_BYE') {
    parts.push(`${norm.legByeRuns} ${norm.legByeRuns === 1 ? 'leg bye' : 'leg byes'}`);
  } else if (norm.isBoundary && norm.battingRuns === 6) {
    parts.push('SIX');
  } else if (norm.isBoundary && norm.battingRuns === 4) {
    parts.push('FOUR');
  } else if (norm.battingRuns === 0 && !delivery.wicket) {
    parts.push('no run');
  } else if (norm.battingRuns > 0) {
    parts.push(`${norm.battingRuns} ${norm.battingRuns === 1 ? 'run' : 'runs'}`);
  }

  if (delivery.wicket) {
    parts.push(`OUT (${delivery.wicket.type})`);
  }

  return `${prefix}, ${parts.join(', ')}`;
}

/**
 * Pure, deterministic innings scoring transition.
 * Runs in O(P) time/memory where P is the fixed team roster size (11 in T20) — constant
 * relative to total match history N (never replays previous deliveries).
 * Never mutates input state or delivery objects, never calls I/O, never generates randomness,
 * and never allocates database sequence numbers.
 */
export function applyDelivery(state: InningsState, delivery: DeliveryInput): DeliveryOutcome {
  const norm = validateAndNormalizeDelivery(state, delivery);

  const strikerId = state.strikerId!;
  const nonStrikerId = state.nonStrikerId!;
  const currentStriker = state.batters[strikerId]!;
  const currentBowler = state.bowlers[delivery.bowlerId]!;

  const wasFreeHit = state.freeHit;
  // A no-ball arms the next delivery as a free hit; a wide/no-ball preserves it; a legal delivery consumes it.
  let freeHitAfter = wasFreeHit;
  if (delivery.extraType === 'NO_BALL') {
    freeHitAfter = true;
  } else if (norm.isLegal) {
    freeHitAfter = false;
  }

  const newTotalRuns = state.totalRuns + norm.totalRuns;
  const newLegalBalls = state.legalBalls + (norm.isLegal ? 1 : 0);
  const newWickets = state.wickets + (delivery.wicket ? 1 : 0);

  const newExtras = {
    wides: state.extras.wides + norm.wideRuns,
    noBalls: state.extras.noBalls + norm.noBallPenalty,
    byes: state.extras.byes + norm.byeRuns,
    legByes: state.extras.legByes + norm.legByeRuns,
    total: state.extras.total + norm.totalExtras,
  };

  const endReason = checkInningsCompletion(
    state.inningsNumber,
    newTotalRuns,
    newWickets,
    newLegalBalls,
    state.targetRuns,
    state.config,
  );
  const inningsCompleted = endReason !== null;

  // Update active over counters (legal balls and physical delivery count are tracked separately).
  const overNumber = state.currentOver.overNumber;
  const newOverDeliveryCount = state.currentOver.deliveryCount + 1;
  const newOverLegalBalls = state.currentOver.legalBalls + (norm.isLegal ? 1 : 0);
  const updatedOver: ActiveOverState = {
    overNumber,
    bowlerId: delivery.bowlerId,
    legalBalls: newOverLegalBalls,
    deliveryCount: newOverDeliveryCount,
    teamRuns: state.currentOver.teamRuns + norm.totalRuns,
    bowlerRuns: state.currentOver.bowlerRuns + norm.bowlerCreditedRuns,
    wickets: state.currentOver.wickets + (delivery.wicket ? 1 : 0),
  };

  const overCompleted = norm.isLegal && isOverComplete(newOverLegalBalls, state.config.legalBallsPerOver);
  const completedOver: OverResultRecord | null = overCompleted
    ? buildOverResult(state.inningsNumber, updatedOver, 'COMPLETED')
    : null;
  // If innings ends mid-over (all out or target reached), emit VOIDED over result (0 prediction points).
  const voidedOver: OverResultRecord | null =
    inningsCompleted && !overCompleted && updatedOver.deliveryCount > 0
      ? buildOverResult(state.inningsNumber, updatedOver, 'VOIDED')
      : null;

  // Update batter stats immutably.
  const isFour = norm.isBoundary && norm.battingRuns === 4;
  const isSix = norm.isBoundary && norm.battingRuns === 6;

  let nextBatters: Record<string, BatterStats> = {
    ...state.batters,
    [strikerId]: {
      ...currentStriker,
      status: 'NOT_OUT',
      runs: currentStriker.runs + norm.battingRuns,
      ballsFaced: currentStriker.ballsFaced + (norm.countsAsBallFaced ? 1 : 0),
      fours: currentStriker.fours + (isFour ? 1 : 0),
      sixes: currentStriker.sixes + (isSix ? 1 : 0),
    },
  };

  // Determine crease positions after physical crossing runs (automatic wide/no-ball penalties do NOT rotate strike).
  let nextStrikerId: string | null = strikerId;
  let nextNonStrikerId: string | null = nonStrikerId;
  if (norm.completedRuns % 2 === 1) {
    nextStrikerId = nonStrikerId;
    nextNonStrikerId = strikerId;
  }

  let dismissedPlayerId: string | null = null;
  let bowlerCreditedWicket = false;

  if (delivery.wicket) {
    dismissedPlayerId = delivery.wicket.dismissedRole === 'STRIKER' ? strikerId : nonStrikerId;
    bowlerCreditedWicket = BOWLER_CREDITED_DISMISSALS.has(delivery.wicket.type);

    const dismissedRecord = nextBatters[dismissedPlayerId]!;
    nextBatters = {
      ...nextBatters,
      [dismissedPlayerId]: {
        ...dismissedRecord,
        status: 'OUT',
        dismissal: {
          type: delivery.wicket.type,
          bowlerId: bowlerCreditedWicket ? delivery.bowlerId : null,
          description: formatDismissalText(delivery.wicket.type, currentBowler.name),
        },
      },
    };

    if (!inningsCompleted) {
      if (!delivery.incomingBatterId) {
        throw new ScoringError(
          'MISSING_INCOMING_BATTER',
          'incomingBatterId is required when a wicket falls and the innings continues',
        );
      }
      const incoming = nextBatters[delivery.incomingBatterId];
      if (!incoming) {
        throw new ScoringError(
          'INVALID_PLAYER',
          `Incoming batter "${delivery.incomingBatterId}" does not belong to batting team`,
        );
      }
      if (incoming.status !== 'YET_TO_BAT') {
        throw new ScoringError(
          'INVALID_PLAYER',
          `Incoming batter "${incoming.name}" has already batted or is already at the crease`,
        );
      }

      nextBatters = {
        ...nextBatters,
        [incoming.playerId]: {
          ...incoming,
          status: 'NOT_OUT',
        },
      };

      // Current MCC Law 18.11 (2022): on a catch, the incoming batter takes the striker's end
      // (before any end-of-over swap), regardless of whether the batters crossed.
      if (delivery.wicket.type === 'CAUGHT') {
        nextStrikerId = incoming.playerId;
        nextNonStrikerId = nonStrikerId;
      } else if (nextStrikerId === dismissedPlayerId) {
        nextStrikerId = incoming.playerId;
      } else {
        nextNonStrikerId = incoming.playerId;
      }
    } else {
      // Clear dismissed batter slot when the innings ends so no dismissed player remains "on strike".
      if (nextStrikerId === dismissedPlayerId) nextStrikerId = null;
      if (nextNonStrikerId === dismissedPlayerId) nextNonStrikerId = null;
    }
  }

  // End-of-over strike rotation occurs AFTER run-based swaps and wicket replacement.
  if (overCompleted && !inningsCompleted) {
    const temp = nextStrikerId;
    nextStrikerId = nextNonStrikerId;
    nextNonStrikerId = temp;
  }

  // Maiden counts when a completed 6-legal-ball over concedes 0 batter/wide/no-ball runs (byes/leg-byes allowed).
  const isMaiden = overCompleted && updatedOver.bowlerRuns === 0;
  const nextBowlers: Record<string, BowlerStats> = {
    ...state.bowlers,
    [delivery.bowlerId]: {
      ...currentBowler,
      legalBalls: currentBowler.legalBalls + (norm.isLegal ? 1 : 0),
      runsConceded: currentBowler.runsConceded + norm.bowlerRunsConceded,
      wickets: currentBowler.wickets + (bowlerCreditedWicket ? 1 : 0),
      wides: currentBowler.wides + (delivery.extraType === 'WIDE' ? 1 : 0),
      noBalls: currentBowler.noBalls + (delivery.extraType === 'NO_BALL' ? 1 : 0),
      maidens: currentBowler.maidens + (isMaiden ? 1 : 0),
    },
  };

  const nextOverState: ActiveOverState =
    overCompleted && !inningsCompleted
      ? {
          overNumber: overNumber + 1,
          bowlerId: null,
          legalBalls: 0,
          deliveryCount: 0,
          teamRuns: 0,
          bowlerRuns: 0,
          wickets: 0,
        }
      : updatedOver;

  const oversAfter = formatOvers(newLegalBalls, state.config.legalBallsPerOver);
  const nextFreeHit = inningsCompleted ? false : freeHitAfter;

  const nextState: InningsState = {
    ...state,
    status: inningsCompleted ? 'COMPLETED' : 'LIVE',
    endReason,
    totalRuns: newTotalRuns,
    wickets: newWickets,
    legalBalls: newLegalBalls,
    extras: newExtras,
    strikerId: nextStrikerId,
    nonStrikerId: nextNonStrikerId,
    currentBowlerId: overCompleted || inningsCompleted ? null : delivery.bowlerId,
    previousBowlerId: overCompleted ? delivery.bowlerId : state.previousBowlerId,
    freeHit: nextFreeHit,
    currentOver: nextOverState,
    lastSeq: delivery.seq ?? state.lastSeq,
    batters: nextBatters,
    bowlers: nextBowlers,
  };

  const processedDelivery: ProcessedDelivery = {
    seq: delivery.seq ?? null,
    inningsNumber: state.inningsNumber,
    overNumber,
    legalBallInOver: newOverLegalBalls,
    deliveryIndexInOver: newOverDeliveryCount,
    isLegal: norm.isLegal,
    wasFreeHit,
    batterId: strikerId,
    nonStrikerId,
    bowlerId: delivery.bowlerId,
    extraType: delivery.extraType,
    battingRuns: norm.battingRuns,
    extras: {
      wideRuns: norm.wideRuns,
      noBallPenalty: norm.noBallPenalty,
      byeRuns: norm.byeRuns,
      legByeRuns: norm.legByeRuns,
      total: norm.totalExtras,
    },
    totalRuns: norm.totalRuns,
    bowlerRunsConceded: norm.bowlerRunsConceded,
    isBoundary: norm.isBoundary,
    isFour,
    isSix,
    isWicket: Boolean(delivery.wicket),
    wicketType: delivery.wicket?.type ?? null,
    dismissedPlayerId,
    bowlerCreditedWicket,
    scoreRunsAfter: newTotalRuns,
    scoreWicketsAfter: newWickets,
    legalBallsAfter: newLegalBalls,
    oversAfter,
    freeHitAfter: nextFreeHit,
    strikerAfterId: nextStrikerId,
    nonStrikerAfterId: nextNonStrikerId,
    eventCode: formatEventCode(delivery, norm),
    description: buildDescription(
      oversAfter,
      currentBowler.name,
      currentStriker.name,
      delivery,
      norm,
      wasFreeHit,
    ),
  };

  return {
    state: nextState,
    delivery: processedDelivery,
    completedOver,
    voidedOver,
    inningsCompleted,
  };
}

/** Applies a delivery to the currently active innings of a MatchState and updates match result if ended. */
export function applyMatchDelivery(
  matchState: MatchState,
  delivery: DeliveryInput,
): { matchState: MatchState; outcome: DeliveryOutcome } {
  if (matchState.status === 'COMPLETED') {
    throw new ScoringError('MATCH_ALREADY_COMPLETED', 'Match is already completed');
  }

  const active =
    matchState.currentInningsNumber === 1
      ? matchState.firstInnings
      : matchState.secondInnings;

  if (!active) {
    throw new ScoringError('INVALID_STATE', 'Active innings is not initialized');
  }

  const outcome = applyDelivery(active, delivery);

  const firstInnings =
    matchState.currentInningsNumber === 1 ? outcome.state : matchState.firstInnings;
  const secondInnings =
    matchState.currentInningsNumber === 2 ? outcome.state : matchState.secondInnings;

  const result = calculateMatchResult(firstInnings, secondInnings);
  const status = result.status === 'IN_PROGRESS' ? 'LIVE' : 'COMPLETED';

  return {
    matchState: {
      ...matchState,
      firstInnings,
      secondInnings,
      status,
      result,
    },
    outcome,
  };
}

/** Rebuilds innings state deterministically from an initial state and ordered delivery history. */
export function replayInnings(
  initialState: InningsState,
  deliveries: readonly DeliveryInput[],
): {
  state: InningsState;
  processed: ProcessedDelivery[];
  overResults: OverResultRecord[];
} {
  let current = initialState;
  const processed: ProcessedDelivery[] = [];
  const overResults: OverResultRecord[] = [];

  for (const delivery of deliveries) {
    const outcome = applyDelivery(current, delivery);
    current = outcome.state;
    processed.push(outcome.delivery);
    if (outcome.completedOver) overResults.push(outcome.completedOver);
    if (outcome.voidedOver) overResults.push(outcome.voidedOver);
  }

  return { state: current, processed, overResults };
}

/** Verifies core mathematical invariants of an InningsState (throws ScoringError on violation). */
export function verifyInningsInvariants(state: InningsState): void {
  const maxLegalBalls = state.config.maxOvers * state.config.legalBallsPerOver;
  if (state.totalRuns < 0 || state.wickets < 0 || state.legalBalls < 0) {
    throw new ScoringError('INVALID_STATE', 'Runs, wickets, and legalBalls cannot be negative');
  }
  if (state.wickets > state.config.maxWickets) {
    throw new ScoringError('INVALID_STATE', 'Wickets exceed configured maximum');
  }
  if (state.legalBalls > maxLegalBalls) {
    throw new ScoringError('INVALID_STATE', 'Legal balls exceed configured maximum');
  }

  const extrasSum =
    state.extras.wides + state.extras.noBalls + state.extras.byes + state.extras.legByes;
  if (extrasSum !== state.extras.total) {
    throw new ScoringError('INVALID_STATE', 'Extras breakdown does not equal total extras');
  }

  let batterRunsSum = 0;
  let outsCount = 0;
  for (const batter of Object.values(state.batters)) {
    batterRunsSum += batter.runs;
    if (batter.status === 'OUT') outsCount += 1;
  }

  if (batterRunsSum + state.extras.total !== state.totalRuns) {
    throw new ScoringError(
      'INVALID_STATE',
      `Team total (${state.totalRuns}) !== batter runs (${batterRunsSum}) + extras (${state.extras.total})`,
    );
  }
  if (outsCount !== state.wickets) {
    throw new ScoringError(
      'INVALID_STATE',
      `Dismissed batter count (${outsCount}) !== innings wickets (${state.wickets})`,
    );
  }

  let bowlerLegalBalls = 0;
  let bowlerRunsConceded = 0;
  let bowlerWickets = 0;
  for (const bowler of Object.values(state.bowlers)) {
    bowlerLegalBalls += bowler.legalBalls;
    bowlerRunsConceded += bowler.runsConceded;
    bowlerWickets += bowler.wickets;
  }

  if (bowlerLegalBalls !== state.legalBalls) {
    throw new ScoringError('INVALID_STATE', 'Sum of bowler legal balls !== innings legal balls');
  }
  // Bowler runs conceded = batter runs + wides + no-ball penalties (excludes byes & leg-byes).
  const expectedBowlerRuns = batterRunsSum + state.extras.wides + state.extras.noBalls;
  if (bowlerRunsConceded !== expectedBowlerRuns) {
    throw new ScoringError(
      'INVALID_STATE',
      `Bowler runs conceded (${bowlerRunsConceded}) !== expected (${expectedBowlerRuns})`,
    );
  }
  if (bowlerWickets > state.wickets) {
    throw new ScoringError('INVALID_STATE', 'Bowler wickets cannot exceed total wickets');
  }

  if (state.strikerId && state.nonStrikerId && state.strikerId === state.nonStrikerId) {
    throw new ScoringError('INVALID_STATE', 'Striker and non-striker must be distinct');
  }
}
