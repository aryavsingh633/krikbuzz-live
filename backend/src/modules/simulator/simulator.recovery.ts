import type { Prisma } from '../../generated/prisma/client.js';
import {
  createInningsState,
  replayInnings,
  T20_FORMAT_CONFIG,
  verifyInningsInvariants,
  type MatchFormatConfig,
} from '../scoring/index.js';
import { fromBallDeliveryRow } from './simulator.persistence.js';
import { loadTeamRosterById } from './simulator.seed.js';
import type { ActiveMatchContext } from './simulator.types.js';

/**
 * Recovers the exact active innings scoring state from PostgreSQL using ONLY the active
 * innings's ball deliveries (never replays prior match cycles).
 * Fails loudly if persisted innings totals disagree with replayed state — never silently overwrites corruption.
 */
export async function recoverActiveMatchContext(
  tx: Prisma.TransactionClient,
  matchId: string,
): Promise<ActiveMatchContext> {
  const match = await tx.match.findUnique({ where: { id: matchId } });
  if (!match) {
    throw new Error(`Match "${matchId}" not found`);
  }
  if (!match.currentCycleId) {
    throw new Error(`Match "${matchId}" has no active current_cycle_id`);
  }

  const cycle = await tx.matchCycle.findUniqueOrThrow({
    where: { id: match.currentCycleId },
  });

  const activeInnings = await tx.innings.findUniqueOrThrow({
    where: {
      matchCycleId_inningsNumber: {
        matchCycleId: cycle.id,
        inningsNumber: cycle.currentInningsNumber,
      },
    },
  });

  const teamA = await loadTeamRosterById(tx, match.teamAId);
  const teamB = await loadTeamRosterById(tx, match.teamBId);
  const battingTeam = activeInnings.battingTeamId === teamA.id ? teamA : teamB;
  const bowlingTeam = activeInnings.bowlingTeamId === teamA.id ? teamA : teamB;

  let firstInningsTotalRuns: number | null = null;
  if (cycle.currentInningsNumber === 2) {
    const first = await tx.innings.findUniqueOrThrow({
      where: {
        matchCycleId_inningsNumber: {
          matchCycleId: cycle.id,
          inningsNumber: 1,
        },
      },
      select: { totalRuns: true },
    });
    firstInningsTotalRuns = first.totalRuns;
  }

  const config: MatchFormatConfig = {
    maxOvers: match.maxOvers,
    maxWickets: Math.min(T20_FORMAT_CONFIG.maxWickets, battingTeam.players.length - 1),
    legalBallsPerOver: T20_FORMAT_CONFIG.legalBallsPerOver,
    maxOversPerBowler: Math.max(1, Math.ceil(match.maxOvers / 5)),
  };

  const deliveries = await tx.ballDelivery.findMany({
    where: { inningsId: activeInnings.id },
    orderBy: { seq: 'asc' },
  });

  const openingStrikerId = deliveries[0]?.batterId ?? activeInnings.strikerId ?? battingTeam.players[0]!.id;
  const openingNonStrikerId =
    deliveries[0]?.nonStrikerId ?? activeInnings.nonStrikerId ?? battingTeam.players[1]!.id;

  const initial = createInningsState({
    inningsNumber: activeInnings.inningsNumber as 1 | 2,
    battingTeam,
    bowlingTeam,
    strikerId: openingStrikerId,
    nonStrikerId: openingNonStrikerId,
    targetRuns: activeInnings.inningsNumber === 2 ? activeInnings.targetRuns : null,
    config,
  });

  const replayed = replayInnings(initial, deliveries.map(fromBallDeliveryRow));
  const state = replayed.state;
  verifyInningsInvariants(state);

  // Verify database state agrees strictly with deterministic replay before resuming scoring.
  const mismatches: string[] = [];
  if (state.totalRuns !== activeInnings.totalRuns) {
    mismatches.push(`totalRuns db=${activeInnings.totalRuns} replay=${state.totalRuns}`);
  }
  if (state.wickets !== activeInnings.wickets) {
    mismatches.push(`wickets db=${activeInnings.wickets} replay=${state.wickets}`);
  }
  if (state.legalBalls !== activeInnings.legalBalls) {
    mismatches.push(`legalBalls db=${activeInnings.legalBalls} replay=${state.legalBalls}`);
  }
  if (state.extras.wides !== activeInnings.wides) {
    mismatches.push(`wides db=${activeInnings.wides} replay=${state.extras.wides}`);
  }
  if (state.extras.noBalls !== activeInnings.noBalls) {
    mismatches.push(`noBalls db=${activeInnings.noBalls} replay=${state.extras.noBalls}`);
  }
  if (state.extras.byes !== activeInnings.byes) {
    mismatches.push(`byes db=${activeInnings.byes} replay=${state.extras.byes}`);
  }
  if (state.extras.legByes !== activeInnings.legByes) {
    mismatches.push(`legByes db=${activeInnings.legByes} replay=${state.extras.legByes}`);
  }
  if (state.freeHit !== activeInnings.isFreeHit) {
    mismatches.push(`isFreeHit db=${activeInnings.isFreeHit} replay=${state.freeHit}`);
  }
  if (state.strikerId !== activeInnings.strikerId) {
    mismatches.push(`strikerId db=${activeInnings.strikerId} replay=${state.strikerId}`);
  }
  if (state.nonStrikerId !== activeInnings.nonStrikerId) {
    mismatches.push(`nonStrikerId db=${activeInnings.nonStrikerId} replay=${state.nonStrikerId}`);
  }

  if (mismatches.length > 0) {
    throw new Error(
      `Recovered scoring state mismatch for match "${matchId}" innings ${activeInnings.inningsNumber}: ${mismatches.join(', ')}`,
    );
  }

  return {
    matchId: match.id,
    isSimulated: match.isSimulated,
    maxOvers: match.maxOvers,
    lastSeq: match.lastSeq,
    cycleId: cycle.id,
    cycleNumber: cycle.cycleNumber,
    inningsId: activeInnings.id,
    inningsNumber: activeInnings.inningsNumber as 1 | 2,
    teamA,
    teamB,
    firstInningsTotalRuns,
    inningsState: state,
  };
}
