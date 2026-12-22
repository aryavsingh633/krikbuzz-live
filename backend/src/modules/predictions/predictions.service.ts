import type { PrismaClient } from '../../generated/prisma/client.js';
import { AppError } from '../../utils/errors.js';
import { getCurrentOverNumber, type PredictionBucket } from '../scoring/index.js';
import { DEFAULT_TX_MAX_WAIT_MS, DEFAULT_TX_TIMEOUT_MS } from '../simulator/simulator.config.js';
import { fromDbPredictionBucket, toDbPredictionBucket } from '../simulator/simulator.persistence.js';
import type {
  EligiblePredictionWindowDto,
  MyPredictionsResponseDto,
  PredictionDto,
  SubmitPredictionInput,
} from './predictions.types.js';

interface PredictionSqlRow {
  id: string;
  match_id: string;
  cycle_number: number;
  innings_number: number;
  over_number: number;
  bucket: string;
  actual_bucket: string | null;
  actual_runs: number | null;
  status: 'PENDING' | 'SETTLED' | 'VOIDED';
  points_awarded: number | null;
  created_at: Date;
  settled_at: Date | null;
}

function mapPredictionRow(row: PredictionSqlRow): PredictionDto {
  return {
    id: row.id,
    matchId: row.match_id,
    cycleNumber: row.cycle_number,
    innings: row.innings_number,
    over: row.over_number,
    bucket: row.bucket as PredictionBucket,
    actualBucket: row.actual_bucket ? (row.actual_bucket as PredictionBucket) : null,
    actualRuns: row.actual_runs,
    status: row.status,
    pointsAwarded: row.points_awarded,
    createdAt: row.created_at.toISOString(),
    settledAt: row.settled_at ? row.settled_at.toISOString() : null,
  };
}

/**
 * Determines the SINGLE eligible upcoming prediction over from authoritative DB state.
 *
 * Policy (reconciling usability + locking rules):
 * - Before ANY delivery commits for the current over (legal ball, wide, OR no-ball):
 *   that current over itself is OPEN.
 * - The moment the FIRST delivery (including wides/no-balls) commits for the current over:
 *   that over is LOCKED, and the immediate NEXT unstarted over (currentOver + 1, or
 *   Innings 2 Over 1 when Innings 1's final over is in progress) becomes OPEN while the
 *   current over is being played — never arbitrary distant future overs!
 * - Prevents impossible <2s inter-over UX windows without pausing the 2s live simulator.
 */
export function computeEligibleWindow(params: {
  cycleNumber: number;
  cycleStatus: 'LIVE' | 'COMPLETED';
  inningsNumber: number;
  inningsStatus: 'LIVE' | 'COMPLETED';
  legalBalls: number;
  maxOvers: number;
  currentOverHasAnyDelivery: boolean;
}): {
  currentOver: number;
  currentOverLocked: boolean;
  eligible: EligiblePredictionWindowDto | null;
} {
  const currentOver = getCurrentOverNumber(params.legalBalls, params.maxOvers);
  if (params.cycleStatus !== 'LIVE' || params.inningsStatus !== 'LIVE') {
    return { currentOver, currentOverLocked: true, eligible: null };
  }

  if (!params.currentOverHasAnyDelivery) {
    return {
      currentOver,
      currentOverLocked: false,
      eligible: {
        cycleNumber: params.cycleNumber,
        innings: params.inningsNumber,
        over: currentOver,
        status: 'OPEN',
      },
    };
  }

  // Current over has started (including wide/no-ball) -> locked! Open immediate next over.
  if (currentOver < params.maxOvers) {
    return {
      currentOver,
      currentOverLocked: true,
      eligible: {
        cycleNumber: params.cycleNumber,
        innings: params.inningsNumber,
        over: currentOver + 1,
        status: 'OPEN',
      },
    };
  }

  if (params.inningsNumber === 1) {
    return {
      currentOver,
      currentOverLocked: true,
      eligible: {
        cycleNumber: params.cycleNumber,
        innings: 2,
        over: 1,
        status: 'OPEN',
      },
    };
  }

  // Final over of innings 2 already started -> no eligible over left in this cycle.
  return { currentOver, currentOverLocked: true, eligible: null };
}

function isUniqueConstraintError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === 'P2002'
  );
}

export interface PredictionsService {
  submitPrediction(
    matchId: string,
    userId: string,
    input: SubmitPredictionInput,
  ): Promise<PredictionDto>;
  getMyPredictions(
    matchId: string,
    userId: string,
    limit: number,
  ): Promise<MyPredictionsResponseDto>;
}

export function createPredictionsService(prisma: PrismaClient): PredictionsService {
  return {
    /**
     * Concurrency-safe prediction submission sharing the simulator's authoritative lock order:
     * ALWAYS locks `SELECT ... FROM matches WHERE id = $1 FOR UPDATE` first so prediction
     * submission and over-start delivery commits serialize strictly in PostgreSQL.
     */
    async submitPrediction(
      matchId: string,
      userId: string,
      input: SubmitPredictionInput,
    ): Promise<PredictionDto> {
      try {
        return await prisma.$transaction(
          async (tx) => {
            // 1. Lock the authoritative match row first (exact same lock order as simulator).
            const lockedRows = await tx.$queryRaw<
              Array<{ id: string; max_overs: number; current_cycle_id: string | null }>
            >`
              SELECT id, max_overs, current_cycle_id
              FROM matches
              WHERE id = ${matchId}
              FOR UPDATE
            `;
            const match = lockedRows[0];
            if (!match) {
              throw new AppError(404, `Match "${matchId}" not found`, 'MATCH_NOT_FOUND');
            }
            if (!match.current_cycle_id) {
              throw new AppError(409, 'Match has no active cycle', 'MATCH_CYCLE_NOT_ACTIVE');
            }

            // 2. Read authoritative active cycle & innings state inside the lock.
            const cycle = await tx.matchCycle.findUniqueOrThrow({
              where: { id: match.current_cycle_id },
            });
            if (cycle.status !== 'LIVE') {
              throw new AppError(409, 'Current match cycle has ended', 'CYCLE_COMPLETED');
            }

            // Optional stale-tab guard: frontend passes expectedCycleNumber so a click made
            // right before cycle rollover never lands inside the brand-new cycle silently.
            if (
              input.expectedCycleNumber !== undefined &&
              input.expectedCycleNumber !== cycle.cycleNumber
            ) {
              throw new AppError(
                409,
                `Match advanced to cycle #${cycle.cycleNumber}; please refresh and resubmit`,
                'STALE_MATCH_CYCLE',
              );
            }

            if (input.over > match.max_overs) {
              throw new AppError(
                400,
                `Over must be between 1 and ${match.max_overs} for this match`,
                'VALIDATION_ERROR',
              );
            }

            const activeInnings = await tx.innings.findUniqueOrThrow({
              where: {
                matchCycleId_inningsNumber: {
                  matchCycleId: cycle.id,
                  inningsNumber: cycle.currentInningsNumber,
                },
              },
            });

            // 3. Check if ANY delivery (legal, wide, OR no-ball!) has started the requested over
            //    or the active innings's current over.
            const currentOver = getCurrentOverNumber(activeInnings.legalBalls, match.max_overs);
            const currentOverBall = await tx.ballDelivery.findFirst({
              where: { inningsId: activeInnings.id, overNumber: currentOver },
              select: { id: true },
            });

            const { eligible } = computeEligibleWindow({
              cycleNumber: cycle.cycleNumber,
              cycleStatus: cycle.status,
              inningsNumber: activeInnings.inningsNumber,
              inningsStatus: activeInnings.status,
              legalBalls: activeInnings.legalBalls,
              maxOvers: match.max_overs,
              currentOverHasAnyDelivery: currentOverBall !== null,
            });

            if (input.innings < activeInnings.inningsNumber) {
              throw new AppError(409, 'Requested innings has already completed', 'INNINGS_COMPLETED');
            }
            if (input.innings === activeInnings.inningsNumber && input.over <= currentOver) {
              // Explicitly report OVER_LOCKED when the over already started (even with a wide/no-ball).
              const reqStarted =
                input.over < currentOver || (input.over === currentOver && currentOverBall !== null);
              if (reqStarted) {
                throw new AppError(
                  409,
                  `Over ${input.over} of innings ${input.innings} is already locked`,
                  'OVER_LOCKED',
                );
              }
            }
            if (
              !eligible ||
              input.innings !== eligible.innings ||
              input.over !== eligible.over
            ) {
              throw new AppError(
                409,
                eligible
                  ? `Only upcoming innings ${eligible.innings}, over ${eligible.over} is open for prediction`
                  : 'No upcoming over is currently open in this cycle',
                'OVER_NOT_ELIGIBLE',
              );
            }

            // Extra defense: confirm zero deliveries exist in the target over if target is in current innings.
            if (input.innings === activeInnings.inningsNumber) {
              const targetStarted = await tx.ballDelivery.findFirst({
                where: { inningsId: activeInnings.id, overNumber: input.over },
                select: { id: true },
              });
              if (targetStarted) {
                throw new AppError(
                  409,
                  `Over ${input.over} of innings ${input.innings} is already locked`,
                  'OVER_LOCKED',
                );
              }
            }

            const dbBucket = toDbPredictionBucket(input.bucket)!;
            const created = await tx.prediction.create({
              data: {
                matchId,
                matchCycleId: cycle.id,
                userId,
                inningsNumber: input.innings,
                overNumber: input.over,
                bucket: dbBucket,
                status: 'PENDING',
              },
            });

            return {
              id: created.id,
              matchId: created.matchId,
              cycleNumber: cycle.cycleNumber,
              innings: created.inningsNumber,
              over: created.overNumber,
              bucket: fromDbPredictionBucket(created.bucket)!,
              actualBucket: null,
              actualRuns: null,
              status: created.status,
              pointsAwarded: created.pointsAwarded,
              createdAt: created.createdAt.toISOString(),
              settledAt: null,
            };
          },
          { maxWait: DEFAULT_TX_MAX_WAIT_MS, timeout: DEFAULT_TX_TIMEOUT_MS },
        );
      } catch (err) {
        if (err instanceof AppError) throw err;
        // Final DB-level duplicate protection (never continue using an aborted tx!).
        if (isUniqueConstraintError(err)) {
          throw new AppError(
            409,
            'You have already submitted a prediction for this over',
            'DUPLICATE_PREDICTION',
          );
        }
        throw err;
      }
    },

    /**
     * Returns authoritative prediction eligibility + the authenticated user's own recent
     * predictions ONLY (never exposes another user's private prediction history).
     */
    async getMyPredictions(
      matchId: string,
      userId: string,
      limit: number,
    ): Promise<MyPredictionsResponseDto> {
      const match = await prisma.match.findUnique({
        where: { id: matchId },
        select: { id: true, maxOvers: true, currentCycleId: true },
      });
      if (!match) {
        throw new AppError(404, `Match "${matchId}" not found`, 'MATCH_NOT_FOUND');
      }

      let cycleNumber = 1;
      let currentInnings: number | null = null;
      let currentOver: number | null = null;
      let currentOverLocked = true;
      let eligible: EligiblePredictionWindowDto | null = null;
      let activeCycleId: string | null = null;

      if (match.currentCycleId) {
        const cycle = await prisma.matchCycle.findUnique({
          where: { id: match.currentCycleId },
        });
        if (cycle) {
          activeCycleId = cycle.id;
          cycleNumber = cycle.cycleNumber;
          const activeInnings = await prisma.innings.findUnique({
            where: {
              matchCycleId_inningsNumber: {
                matchCycleId: cycle.id,
                inningsNumber: cycle.currentInningsNumber,
              },
            },
          });
          if (activeInnings) {
            currentInnings = activeInnings.inningsNumber;
            const cOver = getCurrentOverNumber(activeInnings.legalBalls, match.maxOvers);
            const hasDelivery = await prisma.ballDelivery.findFirst({
              where: { inningsId: activeInnings.id, overNumber: cOver },
              select: { id: true },
            });
            const computed = computeEligibleWindow({
              cycleNumber: cycle.cycleNumber,
              cycleStatus: cycle.status,
              inningsNumber: activeInnings.inningsNumber,
              inningsStatus: activeInnings.status,
              legalBalls: activeInnings.legalBalls,
              maxOvers: match.maxOvers,
              currentOverHasAnyDelivery: hasDelivery !== null,
            });
            currentOver = computed.currentOver;
            currentOverLocked = computed.currentOverLocked;
            eligible = computed.eligible;
          }
        }
      }

      const historyRows = await prisma.$queryRaw<PredictionSqlRow[]>`
        SELECT
          p.id,
          p.match_id,
          mc.cycle_number,
          p.innings_number,
          p.over_number,
          p.bucket::text AS bucket,
          o.actual_bucket::text AS actual_bucket,
          o.total_runs AS actual_runs,
          p.status::text AS status,
          p.points_awarded,
          p.created_at,
          p.settled_at
        FROM predictions p
        JOIN match_cycles mc ON mc.id = p.match_cycle_id
        LEFT JOIN over_results o
          ON o.match_cycle_id = p.match_cycle_id
         AND o.innings_number = p.innings_number
         AND o.over_number = p.over_number
        WHERE p.match_id = ${matchId}
          AND p.user_id = ${userId}::uuid
        ORDER BY p.created_at DESC
        LIMIT ${limit}
      `;

      const predictions = historyRows.map(mapPredictionRow);
      let existingForEligible: PredictionDto | null = null;
      if (eligible && activeCycleId) {
        const existingRows = await prisma.$queryRaw<PredictionSqlRow[]>`
          SELECT
            p.id,
            p.match_id,
            mc.cycle_number,
            p.innings_number,
            p.over_number,
            p.bucket::text AS bucket,
            o.actual_bucket::text AS actual_bucket,
            o.total_runs AS actual_runs,
            p.status::text AS status,
            p.points_awarded,
            p.created_at,
            p.settled_at
          FROM predictions p
          JOIN match_cycles mc ON mc.id = p.match_cycle_id
          LEFT JOIN over_results o
            ON o.match_cycle_id = p.match_cycle_id
           AND o.innings_number = p.innings_number
           AND o.over_number = p.over_number
          WHERE p.user_id = ${userId}::uuid
            AND p.match_cycle_id = ${activeCycleId}::uuid
            AND p.innings_number = ${eligible.innings}::smallint
            AND p.over_number = ${eligible.over}::smallint
          LIMIT 1
        `;
        if (existingRows[0]) {
          existingForEligible = mapPredictionRow(existingRows[0]);
        }
      }

      return {
        matchId,
        cycleNumber,
        currentInnings,
        currentOver,
        currentOverLocked,
        eligible,
        existingForEligible,
        predictions,
      };
    },
  };
}
