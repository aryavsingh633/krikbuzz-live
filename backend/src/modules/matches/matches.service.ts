import { once } from 'node:events';
import type { Response } from 'express';
import type { PrismaClient } from '../../generated/prisma/client.js';
import { AppError } from '../../utils/errors.js';
import { toSafeSeqNumber } from '../scoring/index.js';
import {
  MatchNotFoundError,
  type SimulatorService,
} from '../simulator/simulator.service.js';
import {
  formatInningsSummary,
  serializeBallRow,
  type BallQueryRow,
} from './matches.serialization.js';
import type { BallDto, MatchSummaryDto } from './matches.types.js';

const BALL_BATCH_SIZE = 1_000;

interface MatchSummarySqlRow {
  id: string;
  title: string;
  is_simulated: boolean;
  last_seq: bigint;
  max_overs: number;
  team_a_code: string;
  team_a_name: string;
  team_b_code: string;
  team_b_name: string;
  cycle_status: 'LIVE' | 'COMPLETED' | null;
  cycle_number: number | null;
  innings_number: number | null;
  batting_team_code: string | null;
  bowling_team_code: string | null;
  total_runs: number | null;
  wickets: number | null;
  legal_balls: number | null;
  target_runs: number | null;
  is_free_hit: boolean | null;
}

interface BallSqlRow {
  seq: bigint;
  match_id: string;
  cycle_number: number;
  innings_number: number;
  over_number: number;
  legal_ball_in_over: number;
  delivery_index_in_over: number;
  is_legal: boolean;
  batting_runs: number;
  extra_type: BallDto['extraType'];
  extra_runs: number;
  wide_runs: number;
  no_ball_runs: number;
  bye_runs: number;
  leg_bye_runs: number;
  total_runs: number;
  is_boundary: boolean;
  completed_runs: number;
  is_wicket: boolean;
  wicket_type: BallDto['wicketType'];
  score_runs_after: number;
  score_wickets_after: number;
  legal_balls_after: number;
  event_code: string;
  description: string;
  created_at: Date;
  batter_name: string;
  non_striker_name: string;
  bowler_name: string;
  dismissed_player_name: string | null;
  commentary_text: string | null;
}

function mapBallSqlRow(row: BallSqlRow): BallQueryRow {
  return {
    seq: row.seq,
    matchId: row.match_id,
    inningsNumber: row.innings_number,
    overNumber: row.over_number,
    legalBallInOver: row.legal_ball_in_over,
    deliveryIndexInOver: row.delivery_index_in_over,
    isLegal: row.is_legal,
    battingRuns: row.batting_runs,
    extraType: row.extra_type,
    extraRuns: row.extra_runs,
    wideRuns: row.wide_runs,
    noBallRuns: row.no_ball_runs,
    byeRuns: row.bye_runs,
    legByeRuns: row.leg_bye_runs,
    totalRuns: row.total_runs,
    isBoundary: row.is_boundary,
    completedRuns: row.completed_runs,
    isWicket: row.is_wicket,
    wicketType: row.wicket_type,
    scoreRunsAfter: row.score_runs_after,
    scoreWicketsAfter: row.score_wickets_after,
    legalBallsAfter: row.legal_balls_after,
    eventCode: row.event_code,
    description: row.description,
    createdAt: row.created_at,
    matchCycle: { cycleNumber: row.cycle_number },
    batter: { name: row.batter_name },
    nonStriker: { name: row.non_striker_name },
    bowler: { name: row.bowler_name },
    dismissedPlayer: row.dismissed_player_name ? { name: row.dismissed_player_name } : null,
    commentary: row.commentary_text ? { text: row.commentary_text } : null,
  };
}

export async function fetchBallBatch(
  prisma: PrismaClient,
  matchId: string,
  gtSeq: bigint,
  lteSeq: bigint,
  limit: number,
): Promise<BallDto[]> {
  // Flat SQL JOIN avoids Prisma 7's parallel sibling `include` fan-out inside PgTransaction
  // (which triggers pg@8 DeprecationWarning) and executes in a single indexed scan.
  const rows = await prisma.$queryRaw<BallSqlRow[]>`
    SELECT
      b.seq,
      b.match_id,
      mc.cycle_number,
      b.innings_number,
      b.over_number,
      b.legal_ball_in_over,
      b.delivery_index_in_over,
      b.is_legal,
      b.batting_runs,
      b.extra_type,
      b.extra_runs,
      b.wide_runs,
      b.no_ball_runs,
      b.bye_runs,
      b.leg_bye_runs,
      b.total_runs,
      b.is_boundary,
      b.completed_runs,
      b.is_wicket,
      b.wicket_type,
      b.score_runs_after,
      b.score_wickets_after,
      b.legal_balls_after,
      b.event_code,
      b.description,
      b.created_at,
      bat.name AS batter_name,
      ns.name AS non_striker_name,
      bowl.name AS bowler_name,
      dp.name AS dismissed_player_name,
      ac.text AS commentary_text
    FROM ball_deliveries b
    JOIN match_cycles mc ON mc.id = b.match_cycle_id
    JOIN players bat ON bat.id = b.batter_id
    JOIN players ns ON ns.id = b.non_striker_id
    JOIN players bowl ON bowl.id = b.bowler_id
    LEFT JOIN players dp ON dp.id = b.dismissed_player_id
    LEFT JOIN ai_commentary ac ON ac.ball_delivery_id = b.id
    WHERE b.match_id = ${matchId}
      AND b.seq > ${gtSeq}
      AND b.seq <= ${lteSeq}
    ORDER BY b.seq ASC
    LIMIT ${limit}
  `;

  return rows.map((row) => serializeBallRow(mapBallSqlRow(row)));
}

export interface MatchesService {
  listMatches(): Promise<MatchSummaryDto[]>;
  getBallsSince(matchId: string, since: bigint): Promise<BallDto[]>;
  streamBallsSince(matchId: string, since: bigint, res: Response): Promise<void>;
  simulateStep(matchId: string): Promise<{
    action: 'step';
    matchId: string;
    simEnabled: boolean;
    ball: BallDto;
  }>;
}

export function createMatchesService(
  prisma: PrismaClient,
  getSimulatorService: (matchId: string) => SimulatorService,
): MatchesService {
  return {
    /**
     * Reads all matches + active cycles/innings in ONE atomic PostgreSQL SELECT snapshot so
     * scores, overs, and lastSeq are mutually consistent without holding an interactive tx
     * (and without triggering Prisma 7 adapter-pg's parallel include deprecation warning).
     */
    async listMatches(): Promise<MatchSummaryDto[]> {
      const rows = await prisma.$queryRaw<MatchSummarySqlRow[]>`
        SELECT
          m.id,
          m.title,
          m.is_simulated,
          m.last_seq,
          m.max_overs,
          ta.code AS team_a_code,
          ta.name AS team_a_name,
          tb.code AS team_b_code,
          tb.name AS team_b_name,
          mc.status AS cycle_status,
          mc.cycle_number,
          i.innings_number,
          bat.code AS batting_team_code,
          bowl.code AS bowling_team_code,
          i.total_runs,
          i.wickets,
          i.legal_balls,
          i.target_runs,
          i.is_free_hit
        FROM matches m
        JOIN teams ta ON ta.id = m.team_a_id
        JOIN teams tb ON tb.id = m.team_b_id
        LEFT JOIN match_cycles mc ON mc.id = m.current_cycle_id
        LEFT JOIN innings i
          ON i.match_cycle_id = mc.id
         AND i.innings_number = mc.current_innings_number
        LEFT JOIN teams bat ON bat.id = i.batting_team_id
        LEFT JOIN teams bowl ON bowl.id = i.bowling_team_id
        ORDER BY m.created_at ASC
      `;

      return rows.map((row) => ({
        id: row.id,
        title: row.title,
        isSimulated: row.is_simulated,
        status: row.cycle_status ?? 'LIVE',
        lastSeq: toSafeSeqNumber(row.last_seq),
        cycleNumber: row.cycle_number ?? 1,
        maxOvers: row.max_overs,
        teamA: { code: row.team_a_code, name: row.team_a_name },
        teamB: { code: row.team_b_code, name: row.team_b_name },
        currentInnings:
          row.innings_number !== null &&
          row.batting_team_code !== null &&
          row.bowling_team_code !== null &&
          row.total_runs !== null &&
          row.wickets !== null &&
          row.legal_balls !== null
            ? formatInningsSummary({
                inningsNumber: row.innings_number,
                battingTeamCode: row.batting_team_code,
                bowlingTeamCode: row.bowling_team_code,
                totalRuns: row.total_runs,
                wickets: row.wickets,
                legalBalls: row.legal_balls,
                targetRuns: row.target_runs,
                maxOvers: row.max_overs,
                isFreeHit: row.is_free_hit ?? false,
              })
            : null,
      }));
    },

    /**
     * Convenience helper returning committed deliveries with `seq > since` up to the
     * captured `matches.last_seq` watermark. (HTTP endpoint uses `streamBallsSince` so
     * server memory stays bounded to a single 1,000-row batch.)
     */
    async getBallsSince(matchId: string, since: bigint): Promise<BallDto[]> {
      const match = await prisma.match.findUnique({
        where: { id: matchId },
        select: { id: true, lastSeq: true },
      });
      if (!match) {
        throw new AppError(404, `Match "${matchId}" not found`, 'MATCH_NOT_FOUND');
      }

      const watermark = match.lastSeq;
      if (since >= watermark) return [];

      const balls: BallDto[] = [];
      let cursor = since;
      while (cursor < watermark) {
        const batch = await fetchBallBatch(prisma, matchId, cursor, watermark, BALL_BATCH_SIZE);
        if (batch.length === 0) break;
        balls.push(...batch);
        cursor = BigInt(batch[batch.length - 1]!.seq);
      }
      return balls;
    },

    /**
     * Streams `{"balls":[...]}` directly to the HTTP response in bounded 1,000-row SQL batches
     * WITHOUT holding a database transaction open across slow client writes.
     *
     * Safety property: `matches.last_seq` and `ball_deliveries` commit atomically inside the
     * same delivery transaction, and `ball_deliveries` rows are strictly immutable. Therefore,
     * once `watermark = matches.last_seq` is observed, every row `seq <= watermark` is already
     * committed and permanently readable without a long-lived REPEATABLE READ snapshot.
     */
    async streamBallsSince(matchId: string, since: bigint, res: Response): Promise<void> {
      const match = await prisma.match.findUnique({
        where: { id: matchId },
        select: { id: true, lastSeq: true },
      });
      if (!match) {
        throw new AppError(404, `Match "${matchId}" not found`, 'MATCH_NOT_FOUND');
      }

      const watermark = match.lastSeq;
      if (since >= watermark) {
        res.status(200).json({ balls: [] });
        return;
      }

      let clientClosed = false;
      const onClose = () => {
        if (!res.writableEnded) {
          clientClosed = true;
        }
      };
      res.once('close', onClose);

      const writeChunk = async (chunk: string): Promise<boolean> => {
        if (clientClosed || res.destroyed) return false;
        const ok = res.write(chunk);
        if (!ok && !clientClosed && !res.destroyed) {
          const ac = new AbortController();
          try {
            await Promise.race([
              once(res, 'drain', { signal: ac.signal }),
              once(res, 'close', { signal: ac.signal }),
            ]);
          } catch {
            // AbortError is expected for the losing event listener.
          } finally {
            ac.abort();
          }
        }
        return !clientClosed && !res.destroyed;
      };

      res.status(200);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');

      try {
        if (!(await writeChunk('{"balls":['))) return;

        let cursor = since;
        let wroteAny = false;
        while (cursor < watermark && !clientClosed && !res.destroyed) {
          const batch = await fetchBallBatch(prisma, matchId, cursor, watermark, BALL_BATCH_SIZE);
          if (batch.length === 0) break;

          const serialized = batch.map((b) => JSON.stringify(b)).join(',');
          const prefix = wroteAny ? ',' : '';
          if (!(await writeChunk(prefix + serialized))) return;

          wroteAny = true;
          cursor = BigInt(batch[batch.length - 1]!.seq);
        }

        if (!clientClosed && !res.destroyed) {
          res.end(']}');
        }
      } catch (err) {
        // Headers are already sent with HTTP 200; abort socket instead of sending invalid
        // truncated JSON that a client might misinterpret as a complete response.
        console.error(
          '[matches] Error streaming ball history:',
          err instanceof Error ? err.message : 'Unknown error',
        );
        if (!res.destroyed) {
          res.destroy(err instanceof Error ? err : new Error('Stream failed'));
        }
      } finally {
        res.off('close', onClose);
      }
    },

    /**
     * Admin-only manual delivery trigger sharing the exact transactional SimulatorService.
     * - Does NOT acquire, renew, or invalidate simulator_leases (so non-owner instances can
     *   safely step without disrupting the active background leader's lease).
     * - Serializes on `matches FOR UPDATE`, auto-reloads from PostgreSQL if cached lastSeq
     *   diverged due to another instance or scheduled tick, and commits atomically.
     */
    async simulateStep(matchId: string) {
      const match = await prisma.match.findUnique({
        where: { id: matchId },
        select: { id: true, simEnabled: true },
      });
      if (!match) {
        throw new AppError(404, `Match "${matchId}" not found`, 'MATCH_NOT_FOUND');
      }

      const simService = getSimulatorService(matchId);
      let result;
      try {
        result = await simService.stepDelivery();
      } catch (err) {
        if (err instanceof MatchNotFoundError) {
          throw new AppError(404, `Match "${matchId}" not found`, 'MATCH_NOT_FOUND');
        }
        throw err;
      }

      const targetSeq = BigInt(result.event.seq);
      const [ball] = await fetchBallBatch(prisma, matchId, targetSeq - 1n, targetSeq, 1);
      if (!ball) {
        throw new AppError(500, 'Failed to load committed delivery', 'INTERNAL_ERROR');
      }

      return {
        action: 'step' as const,
        matchId,
        simEnabled: match.simEnabled,
        ball,
      };
    },
  };
}
