import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseHandle } from '../db/prisma.js';
import { getTestDatabaseUrl } from './test-db.js';

describe('database schema CRUD, integrity constraints & transactions (krikbuzz_test)', () => {
  let db: DatabaseHandle;
  const suffix = randomUUID().slice(0, 8);
  const matchId = `test-match-${suffix}`;
  const otherMatchId = `other-match-${suffix}`;
  const teamACode = `TA${suffix.slice(0, 4)}`.toUpperCase();
  const teamBCode = `TB${suffix.slice(0, 4)}`.toUpperCase();

  let teamAId = '';
  let teamBId = '';
  let playerA1Id = '';
  let playerA2Id = '';
  let playerB1Id = '';
  let cycleId = '';
  let otherCycleId = '';
  let inningsId = '';
  let deliveryId = '';
  let userId = '';

  beforeAll(async () => {
    db = createDatabase(getTestDatabaseUrl());

    const teamA = await db.prisma.team.create({
      data: { code: teamACode, name: 'Test Team A', shortName: 'TTA' },
    });
    const teamB = await db.prisma.team.create({
      data: { code: teamBCode, name: 'Test Team B', shortName: 'TTB' },
    });
    teamAId = teamA.id;
    teamBId = teamB.id;

    const p1 = await db.prisma.player.create({
      data: { teamId: teamAId, name: 'Batter One', role: 'BATTER', battingOrder: 1 },
    });
    const p2 = await db.prisma.player.create({
      data: { teamId: teamAId, name: 'Batter Two', role: 'BATTER', battingOrder: 2 },
    });
    const b1 = await db.prisma.player.create({
      data: { teamId: teamBId, name: 'Bowler One', role: 'BOWLER', battingOrder: 11, canBowl: true },
    });
    playerA1Id = p1.id;
    playerA2Id = p2.id;
    playerB1Id = b1.id;

    await db.prisma.match.create({
      data: { id: matchId, title: 'Test Match', teamAId, teamBId, maxOvers: 20 },
    });
    await db.prisma.match.create({
      data: { id: otherMatchId, title: 'Other Match', teamAId, teamBId, maxOvers: 20 },
    });

    const cycle = await db.prisma.matchCycle.create({
      data: {
        matchId,
        cycleNumber: 1,
        status: 'LIVE',
        tossWinnerTeamId: teamAId,
        battingFirstTeamId: teamAId,
      },
    });
    cycleId = cycle.id;

    const otherCycle = await db.prisma.matchCycle.create({
      data: {
        matchId: otherMatchId,
        cycleNumber: 1,
        status: 'LIVE',
        tossWinnerTeamId: teamAId,
        battingFirstTeamId: teamAId,
      },
    });
    otherCycleId = otherCycle.id;

    const innings = await db.prisma.innings.create({
      data: {
        matchCycleId: cycleId,
        inningsNumber: 1,
        battingTeamId: teamAId,
        bowlingTeamId: teamBId,
        status: 'LIVE',
      },
    });
    inningsId = innings.id;

    const user = await db.prisma.user.create({
      data: {
        email: `dbtest-${suffix}@example.com`,
        passwordHash: '$2b$04$dummyhashvalueforconstraintcheckonly',
        name: 'DB Tester',
      },
    });
    userId = user.id;

    const delivery = await db.prisma.ballDelivery.create({
      data: {
        matchId,
        matchCycleId: cycleId,
        inningsId,
        seq: 1n,
        inningsNumber: 1,
        overNumber: 1,
        legalBallInOver: 1,
        deliveryIndexInOver: 1,
        isLegal: true,
        batterId: playerA1Id,
        nonStrikerId: playerA2Id,
        bowlerId: playerB1Id,
        battingRuns: 4,
        extraType: 'NONE',
        extraRuns: 0,
        totalRuns: 4,
        isWicket: false,
        scoreRunsAfter: 4,
        scoreWicketsAfter: 0,
        legalBallsAfter: 1,
        eventCode: '4',
        description: '0.1 FOUR',
      },
    });
    deliveryId = delivery.id;
  });

  afterAll(async () => {
    // Delete strictly the rows created by this test in reverse FK order (onDelete: Restrict).
    await db.prisma.aiJob.deleteMany({ where: { dedupeKey: { startsWith: `test-${suffix}:` } } });
    await db.prisma.aiCommentary.deleteMany({ where: { matchId: { in: [matchId, otherMatchId] } } });
    await db.prisma.prediction.deleteMany({ where: { matchId: { in: [matchId, otherMatchId] } } });
    await db.prisma.overResult.deleteMany({ where: { matchCycleId: { in: [cycleId, otherCycleId] } } });
    await db.prisma.ballDelivery.deleteMany({ where: { matchId: { in: [matchId, otherMatchId] } } });
    await db.prisma.innings.deleteMany({ where: { matchCycleId: { in: [cycleId, otherCycleId] } } });
    await db.prisma.matchCycle.deleteMany({ where: { matchId: { in: [matchId, otherMatchId] } } });
    await db.prisma.match.deleteMany({ where: { id: { in: [matchId, otherMatchId] } } });
    await db.prisma.player.deleteMany({ where: { teamId: { in: [teamAId, teamBId] } } });
    await db.prisma.team.deleteMany({ where: { id: { in: [teamAId, teamBId] } } });
    await db.prisma.user.deleteMany({ where: { id: userId } });
    await db.disconnect();
  });

  it('enforces UNIQUE(match_id, seq) on ball_deliveries', async () => {
    await expect(
      db.prisma.ballDelivery.create({
        data: {
          matchId,
          matchCycleId: cycleId,
          inningsId,
          seq: 1n,
          inningsNumber: 1,
          overNumber: 1,
          legalBallInOver: 2,
          deliveryIndexInOver: 2,
          isLegal: true,
          batterId: playerA1Id,
          nonStrikerId: playerA2Id,
          bowlerId: playerB1Id,
          battingRuns: 0,
          extraType: 'NONE',
          extraRuns: 0,
          totalRuns: 0,
          isWicket: false,
          scoreRunsAfter: 4,
          scoreWicketsAfter: 0,
          legalBallsAfter: 2,
          eventCode: '0',
          description: 'dup seq',
        },
      }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('rejects cross-match cycle association on ball_deliveries via composite FK', async () => {
    await expect(
      db.prisma.ballDelivery.create({
        data: {
          matchId,
          // Belongs to otherMatchId — composite FK must reject!
          matchCycleId: otherCycleId,
          inningsId,
          seq: 99n,
          inningsNumber: 1,
          overNumber: 1,
          legalBallInOver: 2,
          deliveryIndexInOver: 2,
          isLegal: true,
          batterId: playerA1Id,
          nonStrikerId: playerA2Id,
          bowlerId: playerB1Id,
          battingRuns: 1,
          extraType: 'NONE',
          extraRuns: 0,
          totalRuns: 1,
          isWicket: false,
          scoreRunsAfter: 5,
          scoreWicketsAfter: 0,
          legalBallsAfter: 2,
          eventCode: '1',
          description: 'cross match',
        },
      }),
    ).rejects.toThrow();
  });

  it('enforces UNIQUE prediction per (user, cycle, innings, over)', async () => {
    await db.prisma.prediction.create({
      data: {
        matchId,
        matchCycleId: cycleId,
        userId,
        inningsNumber: 1,
        overNumber: 2,
        bucket: 'BUCKET_6_10',
      },
    });
    await expect(
      db.prisma.prediction.create({
        data: {
          matchId,
          matchCycleId: cycleId,
          userId,
          inningsNumber: 1,
          overNumber: 2,
          bucket: 'BUCKET_0_5',
        },
      }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('enforces UNIQUE ai_commentary(match_id, seq) and ai_jobs(dedupe_key)', async () => {
    await db.prisma.aiCommentary.create({
      data: {
        matchId,
        seq: 1n,
        ballDeliveryId: deliveryId,
        text: 'Cracking boundary through cover!',
        model: 'test-model',
      },
    });
    await expect(
      db.prisma.aiCommentary.create({
        data: {
          matchId,
          seq: 1n,
          ballDeliveryId: deliveryId,
          text: 'Duplicate commentary',
          model: 'test-model',
        },
      }),
    ).rejects.toMatchObject({ code: 'P2002' });

    const dedupeKey = `test-${suffix}:commentary:1`;
    await db.prisma.aiJob.create({
      data: { jobType: 'COMMENTARY', dedupeKey, payload: { seq: 1 } },
    });
    await expect(
      db.prisma.aiJob.create({
        data: { jobType: 'COMMENTARY', dedupeKey, payload: { seq: 1 } },
      }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('enforces PostgreSQL CHECK constraints (normalized email & prediction points)', async () => {
    await expect(
      db.prisma.user.create({
        data: {
          email: `Upper-${suffix}@EXAMPLE.com`,
          passwordHash: '$2b$04$dummy',
          name: 'Bad Email Case',
        },
      }),
    ).rejects.toThrow();

    await expect(
      db.prisma.prediction.create({
        data: {
          matchId,
          matchCycleId: cycleId,
          userId,
          inningsNumber: 1,
          overNumber: 5,
          bucket: 'BUCKET_0_5',
          pointsAwarded: 7,
        },
      }),
    ).rejects.toThrow();
  });

  it('rolls back database transactions cleanly on error', async () => {
    const email = `rollback-${suffix}@example.com`;
    await expect(
      db.prisma.$transaction(async (tx) => {
        await tx.user.create({
          data: { email, passwordHash: '$2b$04$dummy', name: 'Rollback User' },
        });
        throw new Error('force rollback');
      }),
    ).rejects.toThrow('force rollback');

    const persisted = await db.prisma.user.findUnique({ where: { email } });
    expect(persisted).toBeNull();
  });

  it('rejects Match.currentCycleId pointing to a cycle from another match', async () => {
    await expect(
      db.prisma.match.update({
        where: { id: matchId },
        data: { currentCycleId: otherCycleId },
      }),
    ).rejects.toThrow();

    // Valid same-match cycle succeeds
    const updated = await db.prisma.match.update({
      where: { id: matchId },
      data: { currentCycleId: cycleId },
    });
    expect(updated.currentCycleId).toBe(cycleId);
    // Clear pointer before afterAll cleanup (onDelete: Restrict)
    await db.prisma.match.update({
      where: { id: matchId },
      data: { currentCycleId: null },
    });
  });

  it('enforces ai_jobs fencing_epoch / processing lease CHECK and simulator_leases owner CHECK', async () => {
    await expect(
      db.prisma.aiJob.create({
        data: {
          jobType: 'COMMENTARY',
          dedupeKey: `test-${suffix}:bad-proc`,
          payload: { seq: 1 },
          status: 'PROCESSING',
          // missing workerId & leaseUntil must be rejected!
        },
      }),
    ).rejects.toThrow();

    const job = await db.prisma.aiJob.create({
      data: {
        jobType: 'COMMENTARY',
        dedupeKey: `test-${suffix}:fenced`,
        payload: { seq: 2 },
      },
    });
    expect(job.fencingEpoch).toBe(0n);

    const claimed = await db.prisma.aiJob.update({
      where: { id: job.id },
      data: {
        status: 'PROCESSING',
        workerId: 'worker-a',
        fencingEpoch: { increment: 1 },
        leaseUntil: new Date(Date.now() + 60_000),
      },
    });
    expect(claimed.fencingEpoch).toBe(1n);

    // Simulates a stale claim attempt (wrong epoch) matching 0 rows atomically
    const staleUpdate = await db.prisma.aiJob.updateMany({
      where: { id: job.id, workerId: 'worker-a', fencingEpoch: 0n, status: 'PROCESSING' },
      data: { status: 'DONE' },
    });
    expect(staleUpdate.count).toBe(0);

    await expect(
      db.prisma.simulatorLease.create({
        data: {
          matchId,
          ownerId: '   ',
          fencingEpoch: 0n,
          leaseUntil: new Date(Date.now() + 10_000),
        },
      }),
    ).rejects.toThrow();
  });

  it('accepts valid wide, no-ball + run-out, bye, leg-bye & voided over; rejects illegal combos', async () => {
    // Reject WIDE marked legal
    await expect(
      db.prisma.ballDelivery.create({
        data: {
          matchId,
          matchCycleId: cycleId,
          inningsId,
          seq: 200n,
          inningsNumber: 1,
          overNumber: 1,
          legalBallInOver: 1,
          deliveryIndexInOver: 20,
          isLegal: true,
          batterId: playerA1Id,
          nonStrikerId: playerA2Id,
          bowlerId: playerB1Id,
          battingRuns: 0,
          extraType: 'WIDE',
          extraRuns: 1,
          totalRuns: 1,
          scoreRunsAfter: 5,
          scoreWicketsAfter: 0,
          legalBallsAfter: 1,
          eventCode: 'Wd',
          description: 'invalid legal wide',
        },
      }),
    ).rejects.toThrow();

    // Reject wicket without dismissedPlayerId
    await expect(
      db.prisma.ballDelivery.create({
        data: {
          matchId,
          matchCycleId: cycleId,
          inningsId,
          seq: 201n,
          inningsNumber: 1,
          overNumber: 1,
          legalBallInOver: 2,
          deliveryIndexInOver: 21,
          isLegal: true,
          batterId: playerA1Id,
          nonStrikerId: playerA2Id,
          bowlerId: playerB1Id,
          battingRuns: 0,
          extraType: 'NONE',
          extraRuns: 0,
          totalRuns: 0,
          isWicket: true,
          wicketType: 'BOWLED',
          scoreRunsAfter: 4,
          scoreWicketsAfter: 1,
          legalBallsAfter: 2,
          eventCode: 'W',
          description: 'invalid missing dismissed player',
        },
      }),
    ).rejects.toThrow();

    // Valid WIDE, NO_BALL + RUN_OUT (non-striker), BYE, LEG_BYE (including Phase 4 split columns)
    await db.prisma.ballDelivery.createMany({
      data: [
        {
          matchId,
          matchCycleId: cycleId,
          inningsId,
          seq: 2n,
          inningsNumber: 1,
          overNumber: 1,
          legalBallInOver: 1,
          deliveryIndexInOver: 2,
          isLegal: false,
          batterId: playerA1Id,
          nonStrikerId: playerA2Id,
          bowlerId: playerB1Id,
          battingRuns: 0,
          extraType: 'WIDE',
          extraRuns: 2,
          wideRuns: 2,
          totalRuns: 2,
          completedRuns: 1,
          scoreRunsAfter: 6,
          scoreWicketsAfter: 0,
          legalBallsAfter: 1,
          eventCode: '2Wd',
          description: 'wide + 1',
        },
        {
          matchId,
          matchCycleId: cycleId,
          inningsId,
          seq: 3n,
          inningsNumber: 1,
          overNumber: 1,
          legalBallInOver: 1,
          deliveryIndexInOver: 3,
          isLegal: false,
          batterId: playerA1Id,
          nonStrikerId: playerA2Id,
          bowlerId: playerB1Id,
          battingRuns: 4,
          extraType: 'NO_BALL',
          extraRuns: 1,
          noBallRuns: 1,
          isBoundary: true,
          totalRuns: 5,
          isWicket: true,
          wicketType: 'RUN_OUT',
          dismissedPlayerId: playerA2Id,
          incomingBatterId: playerA1Id,
          scoreRunsAfter: 11,
          scoreWicketsAfter: 1,
          legalBallsAfter: 1,
          eventCode: 'Nb4W',
          description: 'no-ball 4 + run out',
        },
        {
          matchId,
          matchCycleId: cycleId,
          inningsId,
          seq: 4n,
          inningsNumber: 1,
          overNumber: 1,
          legalBallInOver: 2,
          deliveryIndexInOver: 4,
          isLegal: true,
          batterId: playerA1Id,
          nonStrikerId: playerA2Id,
          bowlerId: playerB1Id,
          battingRuns: 0,
          extraType: 'BYE',
          extraRuns: 1,
          byeRuns: 1,
          completedRuns: 1,
          totalRuns: 1,
          scoreRunsAfter: 12,
          scoreWicketsAfter: 1,
          legalBallsAfter: 2,
          eventCode: '1b',
          description: '1 bye',
        },
        {
          matchId,
          matchCycleId: cycleId,
          inningsId,
          seq: 5n,
          inningsNumber: 1,
          overNumber: 1,
          legalBallInOver: 3,
          deliveryIndexInOver: 5,
          isLegal: true,
          batterId: playerA1Id,
          nonStrikerId: playerA2Id,
          bowlerId: playerB1Id,
          battingRuns: 0,
          extraType: 'LEG_BYE',
          extraRuns: 1,
          legByeRuns: 1,
          completedRuns: 1,
          totalRuns: 1,
          scoreRunsAfter: 13,
          scoreWicketsAfter: 1,
          legalBallsAfter: 3,
          eventCode: '1lb',
          description: '1 leg-bye',
        },
      ],
    });

    // Reject invalid extra_runs split sum
    await expect(
      db.prisma.ballDelivery.create({
        data: {
          matchId,
          matchCycleId: cycleId,
          inningsId,
          seq: 202n,
          inningsNumber: 1,
          overNumber: 1,
          legalBallInOver: 3,
          deliveryIndexInOver: 22,
          isLegal: false,
          batterId: playerA1Id,
          nonStrikerId: playerA2Id,
          bowlerId: playerB1Id,
          battingRuns: 0,
          extraType: 'NO_BALL',
          extraRuns: 3,
          noBallRuns: 1,
          byeRuns: 1, // sum 2 != 3 -> must fail CHECK!
          totalRuns: 3,
          scoreRunsAfter: 16,
          scoreWicketsAfter: 1,
          legalBallsAfter: 3,
          eventCode: 'Nb2b',
          description: 'bad split sum',
        },
      }),
    ).rejects.toThrow();

    // Valid combined NO_BALL + BYE + HIT_WICKET support verified in schema
    await db.prisma.ballDelivery.create({
      data: {
        matchId,
        matchCycleId: cycleId,
        inningsId,
        seq: 6n,
        inningsNumber: 1,
        overNumber: 1,
        legalBallInOver: 3,
        deliveryIndexInOver: 6,
        isLegal: false,
        batterId: playerA1Id,
        nonStrikerId: playerA2Id,
        bowlerId: playerB1Id,
        battingRuns: 0,
        extraType: 'NO_BALL',
        extraRuns: 3,
        noBallRuns: 1,
        byeRuns: 2,
        completedRuns: 2,
        totalRuns: 3,
        scoreRunsAfter: 16,
        scoreWicketsAfter: 1,
        legalBallsAfter: 3,
        eventCode: 'Nb2b',
        description: 'combined no-ball + 2 byes',
      },
    });

    // Valid VOIDED incomplete over result
    const voided = await db.prisma.overResult.create({
      data: {
        inningsId,
        matchCycleId: cycleId,
        inningsNumber: 1,
        overNumber: 1,
        status: 'VOIDED',
        totalRuns: 13,
        actualBucket: null,
      },
    });
    expect(voided.status).toBe('VOIDED');
  });
});
