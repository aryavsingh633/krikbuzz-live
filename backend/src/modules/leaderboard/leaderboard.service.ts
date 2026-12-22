import type { Request, Response } from 'express';
import { Router } from 'express';
import type { PrismaClient } from '../../generated/prisma/client.js';
import { AppError } from '../../utils/errors.js';
import type { LeaderboardResponseDto, LeaderboardScope } from './leaderboard.types.js';

interface LeaderboardSnapshotRow {
  match_found: boolean;
  cycle_number: number | null;
  total_count: number;
  rank: bigint | null;
  user_id: string | null;
  name: string | null;
  points: number | null;
  exact_hits: number | null;
  adjacent_hits: number | null;
  settled_predictions: number | null;
}

export interface LeaderboardService {
  getLeaderboard(params: {
    matchId: string;
    scope: LeaderboardScope;
    limit: number;
    offset: number;
  }): Promise<LeaderboardResponseDto>;
}

function validateMatchId(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new AppError(400, 'Invalid match ID', 'VALIDATION_ERROR');
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) {
    throw new AppError(400, 'Match ID must be between 1 and 64 characters', 'VALIDATION_ERROR');
  }
  return trimmed;
}

function validateScope(raw: unknown): LeaderboardScope {
  if (raw === undefined) return 'all';
  if (raw === 'all' || raw === 'cycle') return raw;
  throw new AppError(400, 'Query parameter "scope" must be "all" or "cycle"', 'VALIDATION_ERROR');
}

function validateBoundedInt(
  raw: unknown,
  fallback: number,
  min: number,
  max: number,
  name: string,
): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) {
    throw new AppError(400, `Query parameter "${name}" must be an integer`, 'VALIDATION_ERROR');
  }
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new AppError(400, `Query parameter "${name}" must be between ${min} and ${max}`, 'VALIDATION_ERROR');
  }
  return n;
}

/**
 * Single-snapshot PostgreSQL aggregation leaderboard (zero in-memory prediction scanning,
 * zero N+1 lookups, zero drifted cached counters, and zero cross-cycle torn reads).
 *
 * - Executes `match`, `current_cycle`, `total_count`, AND ranked entries inside ONE single
 *   atomic CTE SELECT so a concurrent match-cycle rollover can never label old-cycle points
 *   with a new cycle number (or vice versa).
 * - Uses standard competition ranking `RANK() OVER (ORDER BY points DESC)` (1, 1, 3) computed
 *   BEFORE LIMIT/OFFSET pagination, with deterministic tie-breaking:
 *   `points DESC, exact_hits DESC, settled_predictions ASC, name ASC, user_id ASC`.
 * - Never selects or exposes email, passwordHash, or private account fields.
 * - Note on pagination: live settlement may shift ranks between separate paginated requests.
 */
export function createLeaderboardService(prisma: PrismaClient): LeaderboardService {
  return {
    async getLeaderboard({ matchId, scope, limit, offset }): Promise<LeaderboardResponseDto> {
      const rows =
        scope === 'cycle'
          ? await prisma.$queryRaw<LeaderboardSnapshotRow[]>`
              WITH target_match AS (
                SELECT m.id, m.current_cycle_id, mc.cycle_number
                FROM matches m
                LEFT JOIN match_cycles mc ON mc.id = m.current_cycle_id
                WHERE m.id = ${matchId}
              ),
              aggregated AS (
                SELECT
                  p.user_id,
                  u.name,
                  COALESCE(SUM(p.points_awarded), 0)::int AS points,
                  COUNT(*) FILTER (WHERE p.points_awarded = 10)::int AS exact_hits,
                  COUNT(*) FILTER (WHERE p.points_awarded = 3)::int AS adjacent_hits,
                  COUNT(*)::int AS settled_predictions
                FROM target_match tm
                JOIN predictions p
                  ON p.match_id = tm.id
                 AND p.match_cycle_id = tm.current_cycle_id
                 AND p.status = 'SETTLED'::"PredictionStatus"
                JOIN users u ON u.id = p.user_id
                GROUP BY p.user_id, u.name
              ),
              ranked AS (
                SELECT
                  RANK() OVER (ORDER BY points DESC) AS rank,
                  COUNT(*) OVER ()::int AS total_count,
                  user_id,
                  name,
                  points,
                  exact_hits,
                  adjacent_hits,
                  settled_predictions
                FROM aggregated
              ),
              paged AS (
                SELECT *
                FROM ranked
                ORDER BY points DESC, exact_hits DESC, settled_predictions ASC, name ASC, user_id ASC
                LIMIT ${limit}
                OFFSET ${offset}
              )
              SELECT
                TRUE AS match_found,
                tm.cycle_number,
                COALESCE((SELECT COUNT(*)::int FROM aggregated), 0) AS total_count,
                p.rank,
                p.user_id,
                p.name,
                p.points,
                p.exact_hits,
                p.adjacent_hits,
                p.settled_predictions
              FROM target_match tm
              LEFT JOIN paged p ON TRUE
              ORDER BY p.points DESC NULLS LAST, p.exact_hits DESC NULLS LAST,
                       p.settled_predictions ASC NULLS LAST, p.name ASC NULLS LAST, p.user_id ASC NULLS LAST
            `
          : await prisma.$queryRaw<LeaderboardSnapshotRow[]>`
              WITH target_match AS (
                SELECT m.id, mc.cycle_number
                FROM matches m
                LEFT JOIN match_cycles mc ON mc.id = m.current_cycle_id
                WHERE m.id = ${matchId}
              ),
              aggregated AS (
                SELECT
                  p.user_id,
                  u.name,
                  COALESCE(SUM(p.points_awarded), 0)::int AS points,
                  COUNT(*) FILTER (WHERE p.points_awarded = 10)::int AS exact_hits,
                  COUNT(*) FILTER (WHERE p.points_awarded = 3)::int AS adjacent_hits,
                  COUNT(*)::int AS settled_predictions
                FROM target_match tm
                JOIN predictions p
                  ON p.match_id = tm.id
                 AND p.status = 'SETTLED'::"PredictionStatus"
                JOIN users u ON u.id = p.user_id
                GROUP BY p.user_id, u.name
              ),
              ranked AS (
                SELECT
                  RANK() OVER (ORDER BY points DESC) AS rank,
                  user_id,
                  name,
                  points,
                  exact_hits,
                  adjacent_hits,
                  settled_predictions
                FROM aggregated
              ),
              paged AS (
                SELECT *
                FROM ranked
                ORDER BY points DESC, exact_hits DESC, settled_predictions ASC, name ASC, user_id ASC
                LIMIT ${limit}
                OFFSET ${offset}
              )
              SELECT
                TRUE AS match_found,
                tm.cycle_number,
                COALESCE((SELECT COUNT(*)::int FROM aggregated), 0) AS total_count,
                p.rank,
                p.user_id,
                p.name,
                p.points,
                p.exact_hits,
                p.adjacent_hits,
                p.settled_predictions
              FROM target_match tm
              LEFT JOIN paged p ON TRUE
              ORDER BY p.points DESC NULLS LAST, p.exact_hits DESC NULLS LAST,
                       p.settled_predictions ASC NULLS LAST, p.name ASC NULLS LAST, p.user_id ASC NULLS LAST
            `;

      if (rows.length === 0) {
        throw new AppError(404, `Match "${matchId}" not found`, 'MATCH_NOT_FOUND');
      }

      const meta = rows[0]!;
      return {
        matchId,
        scope,
        cycleNumber: meta.cycle_number,
        total: meta.total_count,
        leaderboard: rows
          .filter((r) => r.user_id !== null)
          .map((r) => ({
            rank: Number(r.rank!),
            userId: r.user_id!,
            name: r.name!,
            points: r.points!,
            exactHits: r.exact_hits!,
            adjacentHits: r.adjacent_hits!,
            settledPredictions: r.settled_predictions!,
          })),
      };
    },
  };
}

export function createLeaderboardRouter(service: LeaderboardService): Router {
  const router = Router();
  router.get('/:id/leaderboard', async (req: Request, res: Response) => {
    const matchId = validateMatchId(req.params.id);
    const scope = validateScope(req.query.scope);
    const limit = validateBoundedInt(req.query.limit, 50, 1, 100, 'limit');
    const offset = validateBoundedInt(req.query.offset, 0, 0, 10_000, 'offset');
    const payload = await service.getLeaderboard({ matchId, scope, limit, offset });
    res.status(200).json(payload);
  });
  return router;
}
