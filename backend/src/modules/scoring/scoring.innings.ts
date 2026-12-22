import { T20_FORMAT_CONFIG } from './scoring.constants.js';
import { ScoringError } from './scoring.errors.js';
import { getPredictionBucket } from './scoring.overs.js';
import type {
  ActiveOverState,
  BatterStats,
  BowlerStats,
  InningsEndReason,
  InningsState,
  MatchFormatConfig,
  MatchState,
  OverResultRecord,
  TeamRoster,
} from './scoring.types.js';
import { validateTeamRoster } from './scoring.validation.js';

export interface CreateInningsOptions {
  inningsNumber: 1 | 2;
  battingTeam: TeamRoster;
  bowlingTeam: TeamRoster;
  strikerId: string;
  nonStrikerId: string;
  targetRuns?: number | null;
  config?: MatchFormatConfig;
}

export function createInningsState(options: CreateInningsOptions): InningsState {
  const config = options.config ?? T20_FORMAT_CONFIG;
  validateTeamRoster(options.battingTeam, 'battingTeam');
  validateTeamRoster(options.bowlingTeam, 'bowlingTeam');

  if (options.battingTeam.id === options.bowlingTeam.id) {
    throw new ScoringError('INVALID_STATE', 'Batting and bowling teams must be distinct');
  }
  if (options.strikerId === options.nonStrikerId) {
    throw new ScoringError('INVALID_STATE', 'Opening striker and non-striker must be distinct');
  }
  if (options.inningsNumber === 2) {
    if (
      options.targetRuns === undefined ||
      options.targetRuns === null ||
      !Number.isInteger(options.targetRuns) ||
      options.targetRuns < 1
    ) {
      throw new ScoringError(
        'INVALID_STATE',
        'Second innings requires a positive integer targetRuns',
      );
    }
  }

  const batters: Record<string, BatterStats> = {};
  for (const player of options.battingTeam.players) {
    const isOpening = player.id === options.strikerId || player.id === options.nonStrikerId;
    batters[player.id] = {
      playerId: player.id,
      name: player.name,
      battingOrder: player.battingOrder,
      status: isOpening ? 'NOT_OUT' : 'YET_TO_BAT',
      runs: 0,
      ballsFaced: 0,
      fours: 0,
      sixes: 0,
      dismissal: null,
    };
  }

  if (!batters[options.strikerId] || !batters[options.nonStrikerId]) {
    throw new ScoringError(
      'INVALID_PLAYER',
      'Opening batters must belong to the batting team roster',
    );
  }

  const bowlers: Record<string, BowlerStats> = {};
  for (const player of options.bowlingTeam.players) {
    if (player.canBowl) {
      bowlers[player.id] = {
        playerId: player.id,
        name: player.name,
        legalBalls: 0,
        runsConceded: 0,
        wickets: 0,
        wides: 0,
        noBalls: 0,
        maidens: 0,
      };
    }
  }

  const maxWickets = Math.min(config.maxWickets, options.battingTeam.players.length - 1);

  return {
    inningsNumber: options.inningsNumber,
    config: { ...config, maxWickets },
    battingTeam: options.battingTeam,
    bowlingTeam: options.bowlingTeam,
    status: 'LIVE',
    endReason: null,
    totalRuns: 0,
    wickets: 0,
    legalBalls: 0,
    extras: { wides: 0, noBalls: 0, byes: 0, legByes: 0, total: 0 },
    targetRuns: options.inningsNumber === 2 ? (options.targetRuns ?? null) : null,
    strikerId: options.strikerId,
    nonStrikerId: options.nonStrikerId,
    currentBowlerId: null,
    previousBowlerId: null,
    freeHit: false,
    currentOver: {
      overNumber: 1,
      bowlerId: null,
      legalBalls: 0,
      deliveryCount: 0,
      teamRuns: 0,
      bowlerRuns: 0,
      wickets: 0,
    },
    lastSeq: null,
    batters,
    bowlers,
  };
}

/**
 * Pure helper preparing the second innings state from a completed first innings.
 * Target strictly equals firstInnings.totalRuns + 1. Does NOT modify global sequence numbers.
 */
export function prepareSecondInnings(
  firstInnings: InningsState,
  openingStrikerId: string,
  openingNonStrikerId: string,
): InningsState {
  if (firstInnings.inningsNumber !== 1 || firstInnings.status !== 'COMPLETED') {
    throw new ScoringError(
      'INVALID_STATE',
      'Second innings can only be prepared after the first innings is completed',
    );
  }
  return createInningsState({
    inningsNumber: 2,
    battingTeam: firstInnings.bowlingTeam,
    bowlingTeam: firstInnings.battingTeam,
    strikerId: openingStrikerId,
    nonStrikerId: openingNonStrikerId,
    targetRuns: firstInnings.totalRuns + 1,
    config: firstInnings.config,
  });
}

export function createMatchState(options: {
  matchId: string;
  cycleNumber: number;
  isSimulated?: boolean;
  teamA: TeamRoster;
  teamB: TeamRoster;
  battingFirstTeamId: string;
  openingStrikerId: string;
  openingNonStrikerId: string;
  config?: MatchFormatConfig;
}): MatchState {
  const battingFirst =
    options.battingFirstTeamId === options.teamA.id
      ? options.teamA
      : options.battingFirstTeamId === options.teamB.id
        ? options.teamB
        : null;
  if (!battingFirst) {
    throw new ScoringError('INVALID_STATE', 'battingFirstTeamId must match teamA or teamB');
  }
  const bowlingFirst = battingFirst.id === options.teamA.id ? options.teamB : options.teamA;

  const firstInnings = createInningsState({
    inningsNumber: 1,
    battingTeam: battingFirst,
    bowlingTeam: bowlingFirst,
    strikerId: options.openingStrikerId,
    nonStrikerId: options.openingNonStrikerId,
    config: options.config,
  });

  return {
    matchId: options.matchId,
    cycleNumber: options.cycleNumber,
    isSimulated: options.isSimulated ?? true,
    config: firstInnings.config,
    teamA: options.teamA,
    teamB: options.teamB,
    status: 'LIVE',
    firstInnings,
    secondInnings: null,
    currentInningsNumber: 1,
    result: { status: 'IN_PROGRESS' },
  };
}

export function checkInningsCompletion(
  inningsNumber: 1 | 2,
  totalRuns: number,
  wickets: number,
  legalBalls: number,
  targetRuns: number | null,
  config: MatchFormatConfig,
): InningsEndReason | null {
  // Check target achievement first so a chase won on the final legal ball or 10th-ball wide records TARGET_REACHED.
  if (inningsNumber === 2 && targetRuns !== null && totalRuns >= targetRuns) {
    return 'TARGET_REACHED';
  }
  if (wickets >= config.maxWickets) {
    return 'ALL_OUT';
  }
  if (legalBalls >= config.maxOvers * config.legalBallsPerOver) {
    return 'MAX_OVERS';
  }
  return null;
}

export function buildOverResult(
  inningsNumber: 1 | 2,
  over: ActiveOverState,
  status: 'COMPLETED' | 'VOIDED',
): OverResultRecord {
  return {
    inningsNumber,
    overNumber: over.overNumber,
    totalRuns: over.teamRuns,
    wickets: over.wickets,
    legalBalls: over.legalBalls,
    totalDeliveries: over.deliveryCount,
    status,
    // Incomplete overs (all out / target chased mid-over) are VOIDED with null bucket (0 prediction points).
    actualBucket: status === 'COMPLETED' ? getPredictionBucket(over.teamRuns) : null,
  };
}
