import type { Prisma, PrismaClient } from '../../generated/prisma/client.js';
import type { TeamRoster } from '../scoring/index.js';
import {
  DEFAULT_TX_MAX_WAIT_MS,
  DEFAULT_TX_TIMEOUT_MS,
  DEMO_MATCH_ID,
  DEMO_MATCH_TITLE,
  DEMO_MAX_OVERS,
  SIMULATED_MATCH_PRESETS,
  SIMULATED_TEAMS,
  type SeedTeamDef,
} from './simulator.config.js';

export async function loadTeamRosterById(
  client: Prisma.TransactionClient | PrismaClient,
  teamId: string,
): Promise<TeamRoster> {
  const team = await client.team.findUniqueOrThrow({
    where: { id: teamId },
    include: {
      players: { orderBy: { battingOrder: 'asc' } },
    },
  });

  return {
    id: team.id,
    code: team.code,
    name: team.name,
    shortName: team.shortName,
    players: team.players.map((p) => ({
      id: p.id,
      name: p.name,
      role: p.role,
      battingOrder: p.battingOrder,
      canBowl: p.canBowl,
    })),
  };
}

async function seedSingleTeam(
  tx: Prisma.TransactionClient,
  teamDef: SeedTeamDef,
): Promise<TeamRoster> {
  // Use PostgreSQL INSERT ... ON CONFLICT DO NOTHING instead of Prisma upsert(update:{})
  // so concurrent startups across processes never race into P2002 on teams_code_key.
  await tx.$executeRaw`
    INSERT INTO teams (code, name, short_name)
    VALUES (${teamDef.code}, ${teamDef.name}, ${teamDef.shortName})
    ON CONFLICT (code) DO NOTHING
  `;

  const team = await tx.team.findUniqueOrThrow({
    where: { code: teamDef.code },
  });

  for (const playerDef of teamDef.players) {
    await tx.$executeRaw`
      INSERT INTO players (team_id, name, role, batting_order, can_bowl)
      VALUES (${team.id}::uuid, ${playerDef.name}, ${playerDef.role}::"PlayerRole", ${playerDef.battingOrder}, ${playerDef.canBowl})
      ON CONFLICT (team_id, batting_order) DO NOTHING
    `;
  }

  return loadTeamRosterById(tx, team.id);
}

/**
 * Idempotently seeds simulated squads and ensures a permanent match exists
 * (defaulting to id = "demo" with IND & AUS; id = "demo-2" seeds fictional ENG & SA).
 * Safe under concurrent backend startup — never deletes historical teams, players,
 * deliveries, cycles, or resets last_seq.
 */
export async function ensureMatchInitialized(
  prisma: PrismaClient,
  matchId: string = DEMO_MATCH_ID,
  options?: { title?: string; maxOvers?: number; teams?: readonly [SeedTeamDef, SeedTeamDef] },
): Promise<{ matchId: string; createdInitialCycle: boolean }> {
  const preset = SIMULATED_MATCH_PRESETS[matchId];
  const title = options?.title ?? preset?.title ?? DEMO_MATCH_TITLE;
  const maxOvers = options?.maxOvers ?? preset?.maxOvers ?? DEMO_MAX_OVERS;
  const teamDefs = options?.teams ?? preset?.teams ?? [SIMULATED_TEAMS[0]!, SIMULATED_TEAMS[1]!];

  return prisma.$transaction(
    async (tx) => {
      const teamA = await seedSingleTeam(tx, teamDefs[0]);
      const teamB = await seedSingleTeam(tx, teamDefs[1]);

      // Concurrent-safe insert: duplicate startup calls safely no-op.
      await tx.$executeRaw`
        INSERT INTO matches (id, title, is_simulated, team_a_id, team_b_id, max_overs, last_seq, sim_enabled)
        VALUES (${matchId}, ${title}, true, ${teamA.id}::uuid, ${teamB.id}::uuid, ${maxOvers}, 0, true)
        ON CONFLICT (id) DO NOTHING
      `;

      // Acquire authoritative match row lock before checking/creating Cycle 1.
      const lockedRows = await tx.$queryRaw<
        Array<{ id: string; current_cycle_id: string | null; team_a_id: string; team_b_id: string }>
      >`
        SELECT id, current_cycle_id, team_a_id, team_b_id
        FROM matches
        WHERE id = ${matchId}
        FOR UPDATE
      `;
      const locked = lockedRows[0];
      if (!locked) {
        throw new Error(`Match "${matchId}" could not be loaded after initialization`);
      }

      if (locked.current_cycle_id) {
        return { matchId, createdInitialCycle: false };
      }

      const rosterA = await loadTeamRosterById(tx, locked.team_a_id);
      const rosterB = await loadTeamRosterById(tx, locked.team_b_id);

      const maxCycle = await tx.matchCycle.aggregate({
        where: { matchId },
        _max: { cycleNumber: true },
      });
      const nextCycleNumber = (maxCycle._max.cycleNumber ?? 0) + 1;

      const cycle = await tx.matchCycle.create({
        data: {
          matchId,
          cycleNumber: nextCycleNumber,
          status: 'LIVE',
          currentInningsNumber: 1,
          tossWinnerTeamId: rosterA.id,
          battingFirstTeamId: rosterA.id,
        },
      });

      await tx.innings.create({
        data: {
          matchCycleId: cycle.id,
          inningsNumber: 1,
          battingTeamId: rosterA.id,
          bowlingTeamId: rosterB.id,
          status: 'LIVE',
          strikerId: rosterA.players[0]!.id,
          nonStrikerId: rosterA.players[1]!.id,
          isFreeHit: false,
        },
      });

      await tx.match.update({
        where: { id: matchId },
        data: { currentCycleId: cycle.id },
      });

      return { matchId, createdInitialCycle: true };
    },
    { maxWait: DEFAULT_TX_MAX_WAIT_MS, timeout: DEFAULT_TX_TIMEOUT_MS },
  );
}
