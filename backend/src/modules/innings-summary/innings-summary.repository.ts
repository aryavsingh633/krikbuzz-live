import type { Prisma, PrismaClient } from '../../generated/prisma/client.js';
import { isPlainObject } from '../../utils/validators.js';
import { calculateCurrentRunRate, formatOvers, roundRate } from '../scoring/index.js';
import { buildInningsSummaryContext, type InningsSummaryDeliveryInput } from './innings-summary.context.js';
import {
  buildInningsSummaryDedupeKey,
  type ClaimedInningsSummaryJob,
  type InningsSummaryApiEntry,
  type InningsSummaryApiResponse,
  type InningsSummaryContext,
  type InningsSummaryDto,
  type InningsSummaryEntryStatus,
  type InningsSummaryHighlight,
  type InningsSummaryJobPayload,
  type InningsSummaryMatchStats,
  type InningsSummarySnapshot,
} from './innings-summary.types.js';

interface RawSummaryJobRow {
  id: string;
  dedupe_key: string;
  payload: unknown;
  attempts: number;
  max_attempts: number;
  worker_id: string;
  fencing_epoch: bigint;
  last_error: string | null;
}

interface SummarySqlRow {
  id: string;
  match_id: string;
  match_cycle_id: string;
  cycle_number: number;
  innings_id: string;
  innings_number: number;
  terminal_seq: bigint;
  highlights: unknown;
  snapshot: unknown;
  provider: string;
  model: string;
  generated_at: Date;
}

function parseJobPayload(raw: unknown): InningsSummaryJobPayload | null {
  if (!isPlainObject(raw)) return null;
  if (
    typeof raw.matchId !== 'string' ||
    typeof raw.matchCycleId !== 'string' ||
    typeof raw.cycleNumber !== 'number' ||
    typeof raw.inningsId !== 'string' ||
    (raw.inningsNumber !== 1 && raw.inningsNumber !== 2) ||
    typeof raw.terminalSeq !== 'number' ||
    !Number.isSafeInteger(raw.terminalSeq) ||
    raw.terminalSeq < 1
  ) {
    return null;
  }
  return {
    matchId: raw.matchId,
    matchCycleId: raw.matchCycleId,
    cycleNumber: raw.cycleNumber,
    inningsId: raw.inningsId,
    inningsNumber: raw.inningsNumber,
    terminalSeq: raw.terminalSeq,
  };
}

function mapSummaryRow(row: SummarySqlRow): InningsSummaryDto {
  return {
    id: row.id,
    matchId: row.match_id,
    matchCycleId: row.match_cycle_id,
    cycleNumber: row.cycle_number,
    inningsId: row.innings_id,
    inningsNumber: row.innings_number === 2 ? 2 : 1,
    terminalSeq: Number(row.terminal_seq),
    highlights: row.highlights as InningsSummaryHighlight[],
    snapshot: row.snapshot as InningsSummarySnapshot,
    provider: row.provider,
    model: row.model,
    generatedAt: row.generated_at.toISOString(),
  };
}

/**
 * Enqueues exactly one durable INNINGS_SUMMARY job INSIDE the completing delivery's transaction.
 * - Deterministic `dedupe_key = "innings-summary:<inningsId>"` guarantees idempotency.
 * - If the delivery transaction rolls back, this job row rolls back atomically (zero orphans).
 * - Never performs any external AI call inside the transaction.
 */
export async function enqueueInningsSummaryJobInTx(
  tx: Prisma.TransactionClient,
  payload: InningsSummaryJobPayload,
  options: { maxAttempts: number },
): Promise<boolean> {
  const dedupeKey = buildInningsSummaryDedupeKey(payload.inningsId);
  const safeMaxAttempts = Math.max(1, Math.min(10, options.maxAttempts));
  const inserted = await tx.$queryRaw<Array<{ id: string }>>`
    INSERT INTO ai_jobs (job_type, dedupe_key, payload, status, max_attempts, run_after)
    VALUES (
      'INNINGS_SUMMARY'::"AiJobType",
      ${dedupeKey},
      ${JSON.stringify(payload)}::jsonb,
      'PENDING'::"AiJobStatus",
      ${safeMaxAttempts}::smallint,
      clock_timestamp()
    )
    ON CONFLICT (dedupe_key) DO NOTHING
    RETURNING id
  `;
  return inserted.length > 0;
}

/**
 * Claims pending or lease-expired INNINGS_SUMMARY jobs independently of COMMENTARY jobs so a
 * large commentary backlog can NEVER starve innings summaries.
 * Uses `FOR UPDATE SKIP LOCKED` and increments `fencing_epoch` on every claim.
 */
export async function claimPendingInningsSummaryJobs(
  prisma: PrismaClient,
  options: { workerId: string; limit: number; leaseMs: number; matchId?: string },
): Promise<ClaimedInningsSummaryJob[]> {
  const safeLimit = Math.max(1, Math.min(5, options.limit));
  return prisma.$transaction(async (tx) => {
    const rows = options.matchId
      ? await tx.$queryRaw<RawSummaryJobRow[]>`
          WITH candidate_ids AS (
            SELECT id
            FROM ai_jobs
            WHERE job_type = 'INNINGS_SUMMARY'
              AND payload->>'matchId' = ${options.matchId}
              AND (
                (status = 'PENDING' AND run_after <= clock_timestamp())
                OR (status = 'PROCESSING' AND lease_until < clock_timestamp())
              )
            ORDER BY created_at ASC
            LIMIT ${safeLimit}
            FOR UPDATE SKIP LOCKED
          )
          UPDATE ai_jobs j
          SET
            status = 'PROCESSING',
            worker_id = ${options.workerId},
            fencing_epoch = j.fencing_epoch + 1,
            lease_until = clock_timestamp() + (${options.leaseMs} * INTERVAL '1 millisecond'),
            attempts = j.attempts + 1
          FROM candidate_ids c
          WHERE j.id = c.id
          RETURNING j.id, j.dedupe_key, j.payload, j.attempts, j.max_attempts, j.worker_id, j.fencing_epoch, j.last_error
        `
      : await tx.$queryRaw<RawSummaryJobRow[]>`
          WITH candidate_ids AS (
            SELECT id
            FROM ai_jobs
            WHERE job_type = 'INNINGS_SUMMARY'
              AND (
                (status = 'PENDING' AND run_after <= clock_timestamp())
                OR (status = 'PROCESSING' AND lease_until < clock_timestamp())
              )
            ORDER BY created_at ASC
            LIMIT ${safeLimit}
            FOR UPDATE SKIP LOCKED
          )
          UPDATE ai_jobs j
          SET
            status = 'PROCESSING',
            worker_id = ${options.workerId},
            fencing_epoch = j.fencing_epoch + 1,
            lease_until = clock_timestamp() + (${options.leaseMs} * INTERVAL '1 millisecond'),
            attempts = j.attempts + 1
          FROM candidate_ids c
          WHERE j.id = c.id
          RETURNING j.id, j.dedupe_key, j.payload, j.attempts, j.max_attempts, j.worker_id, j.fencing_epoch, j.last_error
        `;

    const claimed: ClaimedInningsSummaryJob[] = [];
    for (const row of rows) {
      const payload = parseJobPayload(row.payload);
      if (!payload) {
        // Mark malformed payload permanently FAILED without crashing the worker loop.
        await tx.$executeRaw`
          UPDATE ai_jobs
          SET status = 'FAILED', last_error = 'MALFORMED_SUMMARY_PAYLOAD', lease_until = NULL, completed_at = clock_timestamp()
          WHERE id = ${row.id}::uuid AND worker_id = ${options.workerId} AND fencing_epoch = ${row.fencing_epoch}
        `;
        continue;
      }
      claimed.push({
        id: row.id,
        dedupeKey: row.dedupe_key,
        payload,
        attempts: row.attempts,
        maxAttempts: row.max_attempts,
        workerId: row.worker_id,
        fencingEpoch: row.fencing_epoch,
        lastError: row.last_error,
      });
    }
    return claimed;
  });
}

/**
 * Loads one completed innings strictly by `(inningsId, matchCycleId, matchId)` inside a
 * short `REPEATABLE READ` snapshot and builds its grounded summary context.
 * Returns null if the innings is missing or still LIVE (unfinished innings are never summarized).
 */
export async function loadCompletedInningsSummaryContext(
  prisma: PrismaClient,
  payload: InningsSummaryJobPayload,
): Promise<InningsSummaryContext | null> {
  return prisma.$transaction(
    async (tx) => {
      const innRows = await tx.$queryRaw<
        Array<{
          id: string;
          match_id: string;
          max_overs: number;
          cycle_number: number;
          innings_number: number;
          status: 'LIVE' | 'COMPLETED';
          total_runs: number;
          wickets: number;
          legal_balls: number;
          extras_total: number;
          wides: number;
          no_balls: number;
          byes: number;
          leg_byes: number;
          target_runs: number | null;
          batting_team_code: string;
          batting_team_name: string;
          bowling_team_code: string;
          bowling_team_name: string;
          team_a_id: string;
          team_b_id: string;
        }>
      >`
        SELECT
          i.id, m.id AS match_id, m.max_overs, mc.cycle_number, i.innings_number, i.status,
          i.total_runs, i.wickets, i.legal_balls,
          i.extras_total, i.wides, i.no_balls, i.byes, i.leg_byes, i.target_runs,
          bt.code AS batting_team_code, bt.name AS batting_team_name,
          bwt.code AS bowling_team_code, bwt.name AS bowling_team_name,
          m.team_a_id, m.team_b_id
        FROM innings i
        JOIN match_cycles mc ON mc.id = i.match_cycle_id
        JOIN matches m ON m.id = mc.match_id
        JOIN teams bt ON bt.id = i.batting_team_id
        JOIN teams bwt ON bwt.id = i.bowling_team_id
        WHERE i.id = ${payload.inningsId}::uuid
          AND i.match_cycle_id = ${payload.matchCycleId}::uuid
          AND mc.match_id = ${payload.matchId}
        LIMIT 1
      `;
      const inn = innRows[0];
      if (!inn || inn.status !== 'COMPLETED') return null;

      const deliveriesRaw = await tx.$queryRaw<
        Array<{
          seq: bigint;
          over_number: number;
          is_legal: boolean;
          batter_id: string;
          batter_name: string;
          bowler_id: string;
          bowler_name: string;
          batting_runs: number;
          extra_type: InningsSummaryDeliveryInput['extraType'];
          extra_runs: number;
          wide_runs: number;
          no_ball_runs: number;
          total_runs: number;
          is_boundary: boolean;
          is_wicket: boolean;
          wicket_type: string | null;
          dismissed_player_id: string | null;
        }>
      >`
        SELECT
          b.seq, b.over_number, b.is_legal,
          b.batter_id, bat.name AS batter_name,
          b.bowler_id, bowl.name AS bowler_name,
          b.batting_runs, b.extra_type, b.extra_runs, b.wide_runs, b.no_ball_runs,
          b.total_runs, b.is_boundary, b.is_wicket, b.wicket_type, b.dismissed_player_id
        FROM ball_deliveries b
        JOIN players bat ON bat.id = b.batter_id
        JOIN players bowl ON bowl.id = b.bowler_id
        WHERE b.innings_id = ${inn.id}::uuid
          AND b.match_cycle_id = ${payload.matchCycleId}::uuid
          AND b.seq <= ${BigInt(payload.terminalSeq)}
        ORDER BY b.seq ASC
      `;

      const roster = await tx.$queryRaw<Array<{ name: string }>>`
        SELECT p.name
        FROM players p
        WHERE p.team_id IN (${inn.team_a_id}::uuid, ${inn.team_b_id}::uuid)
      `;

      const deliveries: InningsSummaryDeliveryInput[] = deliveriesRaw.map((d) => ({
        seq: d.seq,
        overNumber: d.over_number,
        isLegal: d.is_legal,
        batterId: d.batter_id,
        batterName: d.batter_name,
        bowlerId: d.bowler_id,
        bowlerName: d.bowler_name,
        battingRuns: d.batting_runs,
        extraType: d.extra_type,
        extraRuns: d.extra_runs,
        wideRuns: d.wide_runs,
        noBallRuns: d.no_ball_runs,
        totalRuns: d.total_runs,
        isBoundary: d.is_boundary,
        isWicket: d.is_wicket,
        wicketType: d.wicket_type,
        dismissedPlayerId: d.dismissed_player_id,
      }));

      return buildInningsSummaryContext({
        matchId: inn.match_id,
        maxOvers: inn.max_overs,
        cycleNumber: inn.cycle_number,
        inningsNumber: inn.innings_number === 2 ? 2 : 1,
        battingTeam: { code: inn.batting_team_code, name: inn.batting_team_name },
        bowlingTeam: { code: inn.bowling_team_code, name: inn.bowling_team_name },
        totalRuns: inn.total_runs,
        wickets: inn.wickets,
        legalBalls: inn.legal_balls,
        extras: {
          total: inn.extras_total,
          wides: inn.wides,
          noBalls: inn.no_balls,
          byes: inn.byes,
          legByes: inn.leg_byes,
        },
        targetRuns: inn.target_runs,
        terminalSeq: payload.terminalSeq,
        deliveries,
        allPlayerNames: roster.map((r) => r.name),
      });
    },
    { isolationLevel: 'RepeatableRead' },
  );
}

/**
 * Atomically marks a claimed job DONE without calling the AI provider when a canonical
 * `innings_summaries` row already exists for that innings (prevents duplicate AI calls).
 */
export async function markInningsSummaryJobDoneIfSummaryExists(
  prisma: PrismaClient,
  job: ClaimedInningsSummaryJob,
  workerId: string,
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const existing = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM innings_summaries
      WHERE innings_id = ${job.payload.inningsId}::uuid
      LIMIT 1
    `;
    if (existing.length === 0) return false;
    const updated = await tx.$queryRaw<Array<{ id: string }>>`
      UPDATE ai_jobs
      SET status = 'DONE', lease_until = NULL, last_error = NULL, completed_at = clock_timestamp()
      WHERE id = ${job.id}::uuid
        AND status = 'PROCESSING'
        AND worker_id = ${workerId}
        AND fencing_epoch = ${job.fencingEpoch}
        AND lease_until > clock_timestamp()
      RETURNING id
    `;
    return updated.length > 0;
  });
}

/**
 * Atomically verifies worker fencing ownership, persists the canonical InningsSummary row
 * idempotently (`ON CONFLICT (innings_id) DO NOTHING`), and marks the ai_job DONE.
 * Returns null if a stale worker's fencing epoch was superseded (never overwrites newer work).
 */
export async function completeInningsSummaryJobAndPersist(
  prisma: PrismaClient,
  params: {
    job: ClaimedInningsSummaryJob;
    workerId: string;
    highlights: readonly InningsSummaryHighlight[];
    snapshot: InningsSummarySnapshot;
    provider: string;
    model: string;
  },
): Promise<{ dto: InningsSummaryDto; inserted: boolean } | null> {
  const { job, workerId, highlights, snapshot, provider, model } = params;
  if (highlights.length !== 3) {
    throw new Error(`Expected exactly 3 validated highlights, received ${highlights.length}`);
  }

  return prisma.$transaction(async (tx) => {
    const owned = await tx.$queryRaw<Array<{ id: string }>>`
      UPDATE ai_jobs
      SET
        status = 'DONE',
        lease_until = NULL,
        last_error = NULL,
        completed_at = clock_timestamp()
      WHERE id = ${job.id}::uuid
        AND status = 'PROCESSING'
        AND worker_id = ${workerId}
        AND fencing_epoch = ${job.fencingEpoch}
        AND lease_until > clock_timestamp()
      RETURNING id
    `;
    if (owned.length === 0) return null;

    const insertedRows = await tx.$queryRaw<Array<{ id: string }>>`
      INSERT INTO innings_summaries (
        match_id, match_cycle_id, innings_id, innings_number, terminal_seq,
        highlights, snapshot, provider, model
      )
      VALUES (
        ${job.payload.matchId},
        ${job.payload.matchCycleId}::uuid,
        ${job.payload.inningsId}::uuid,
        ${job.payload.inningsNumber}::smallint,
        ${BigInt(job.payload.terminalSeq)},
        ${JSON.stringify(highlights)}::jsonb,
        ${JSON.stringify(snapshot)}::jsonb,
        ${provider.slice(0, 20)},
        ${model.slice(0, 100)}
      )
      ON CONFLICT (innings_id) DO NOTHING
      RETURNING id
    `;

    const fullRows = await tx.$queryRaw<SummarySqlRow[]>`
      SELECT
        s.id, s.match_id, s.match_cycle_id, mc.cycle_number, s.innings_id,
        s.innings_number, s.terminal_seq, s.highlights, s.snapshot,
        s.provider, s.model, s.generated_at
      FROM innings_summaries s
      JOIN match_cycles mc ON mc.id = s.match_cycle_id
      WHERE s.innings_id = ${job.payload.inningsId}::uuid
      LIMIT 1
    `;
    const row = fullRows[0];
    if (!row) return null;
    return { dto: mapSummaryRow(row), inserted: insertedRows.length > 0 };
  });
}

/** Defers a summary job on recoverable quota/429 exhaustion WITHOUT consuming retry attempts. */
export async function deferInningsSummaryJobWithoutPenalty(
  prisma: PrismaClient,
  params: {
    job: ClaimedInningsSummaryJob;
    workerId: string;
    reasonCode: string;
    delayMs: number;
  },
): Promise<boolean> {
  const safeDelay = Math.max(1_000, Math.min(15 * 60_000, Math.round(params.delayMs)));
  const updated = await prisma.$executeRaw`
    UPDATE ai_jobs
    SET
      status = 'PENDING',
      attempts = GREATEST(0, attempts - 1),
      worker_id = NULL,
      lease_until = NULL,
      last_error = ${params.reasonCode.slice(0, 200)},
      run_after = clock_timestamp() + (${safeDelay} * INTERVAL '1 millisecond')
    WHERE id = ${params.job.id}::uuid
      AND status = 'PROCESSING'
      AND worker_id = ${params.workerId}
      AND fencing_epoch = ${params.job.fencingEpoch}
      AND lease_until > clock_timestamp()
  `;
  return Number(updated) > 0;
}

/** Retries or permanently marks FAILED a summary job while respecting fencing ownership. */
export async function failOrRetryInningsSummaryJob(
  prisma: PrismaClient,
  params: {
    job: ClaimedInningsSummaryJob;
    workerId: string;
    reasonCode: string;
    backoffMs: number;
    permanent: boolean;
  },
): Promise<'FAILED' | 'RETRIED' | 'STALE'> {
  const shouldFail = params.permanent || params.job.attempts >= params.job.maxAttempts;
  const safeBackoff = Math.max(500, Math.min(300_000, Math.round(params.backoffMs)));
  const updated = shouldFail
    ? await prisma.$executeRaw`
        UPDATE ai_jobs
        SET
          status = 'FAILED',
          lease_until = NULL,
          last_error = ${params.reasonCode.slice(0, 200)},
          completed_at = clock_timestamp()
        WHERE id = ${params.job.id}::uuid
          AND status = 'PROCESSING'
          AND worker_id = ${params.workerId}
          AND fencing_epoch = ${params.job.fencingEpoch}
      `
    : await prisma.$executeRaw`
        UPDATE ai_jobs
        SET
          status = 'PENDING',
          worker_id = NULL,
          lease_until = NULL,
          last_error = ${params.reasonCode.slice(0, 200)},
          run_after = clock_timestamp() + (${safeBackoff} * INTERVAL '1 millisecond')
        WHERE id = ${params.job.id}::uuid
          AND status = 'PROCESSING'
          AND worker_id = ${params.workerId}
          AND fencing_epoch = ${params.job.fencingEpoch}
      `;
  if (Number(updated) === 0) return 'STALE';
  return shouldFail ? 'FAILED' : 'RETRIED';
}

/**
 * Read-only query returning persisted innings summaries and authoritative job status
 * for either the active match cycle or an explicit historical `cycleNumber`.
 */
export async function getInningsSummariesForMatch(
  prisma: PrismaClient,
  matchId: string,
  requestedCycleNumber?: number,
): Promise<{ status: 'OK'; data: InningsSummaryApiResponse } | { status: 'MATCH_NOT_FOUND' | 'CYCLE_NOT_FOUND' }> {
  const match = await prisma.match.findUnique({
    where: { id: matchId },
    select: { id: true, currentCycleId: true, maxOvers: true },
  });
  if (!match) return { status: 'MATCH_NOT_FOUND' };

  const cycleRows = requestedCycleNumber !== undefined
    ? await prisma.$queryRaw<Array<{ id: string; cycle_number: number; status: 'LIVE' | 'COMPLETED' }>>`
        SELECT id, cycle_number, status
        FROM match_cycles
        WHERE match_id = ${matchId} AND cycle_number = ${requestedCycleNumber}
        LIMIT 1
      `
    : match.currentCycleId
      ? await prisma.$queryRaw<Array<{ id: string; cycle_number: number; status: 'LIVE' | 'COMPLETED' }>>`
          SELECT id, cycle_number, status
          FROM match_cycles
          WHERE id = ${match.currentCycleId}::uuid AND match_id = ${matchId}
          LIMIT 1
        `
      : [];

  const cycle = cycleRows[0];
  if (!cycle) return { status: 'CYCLE_NOT_FOUND' };

  const inningsRows = await prisma.$queryRaw<
    Array<{ id: string; innings_number: number; status: 'LIVE' | 'COMPLETED' }>
  >`
    SELECT id, innings_number, status
    FROM innings
    WHERE match_cycle_id = ${cycle.id}::uuid
    ORDER BY innings_number ASC
  `;

  const summaryRows = await prisma.$queryRaw<SummarySqlRow[]>`
    SELECT
      s.id, s.match_id, s.match_cycle_id, mc.cycle_number, s.innings_id,
      s.innings_number, s.terminal_seq, s.highlights, s.snapshot,
      s.provider, s.model, s.generated_at
    FROM innings_summaries s
    JOIN match_cycles mc ON mc.id = s.match_cycle_id
    WHERE s.match_cycle_id = ${cycle.id}::uuid
    ORDER BY s.innings_number ASC
  `;
  const summaryByInningsId = new Map(summaryRows.map((r) => [r.innings_id, mapSummaryRow(r)]));

  const dedupeKeys = inningsRows.map((i) => buildInningsSummaryDedupeKey(i.id));
  const jobRows =
    dedupeKeys.length === 0
      ? []
      : await prisma.$queryRaw<
          Array<{
            dedupe_key: string;
            status: 'PENDING' | 'PROCESSING' | 'DONE' | 'FAILED';
            attempts: number;
            max_attempts: number;
            last_error: string | null;
          }>
        >`
          SELECT dedupe_key, status, attempts, max_attempts, last_error
          FROM ai_jobs
          WHERE dedupe_key = ANY(${dedupeKeys}::text[])
        `;
  const jobByDedupe = new Map(jobRows.map((j) => [j.dedupe_key, j]));

  const missingCompletedInningsIds = inningsRows
    .filter((inn) => inn.status === 'COMPLETED' && !summaryByInningsId.has(inn.id))
    .map((inn) => inn.id);
  const matchStatsByInningsId = new Map<string, InningsSummaryMatchStats>();
  if (missingCompletedInningsIds.length > 0) {
    const statRows = await prisma.$queryRaw<
      Array<{
        innings_id: string;
        innings_number: number;
        total_runs: number;
        wickets: number;
        legal_balls: number;
        extras_total: number;
        wides: number;
        no_balls: number;
        byes: number;
        leg_byes: number;
        target_runs: number | null;
        bat_code: string;
        bat_name: string;
        bowl_code: string;
        bowl_name: string;
        fours: bigint;
        sixes: bigint;
      }>
    >`
      SELECT
        i.id AS innings_id,
        i.innings_number,
        i.total_runs,
        i.wickets,
        i.legal_balls,
        i.extras_total,
        i.wides,
        i.no_balls,
        i.byes,
        i.leg_byes,
        i.target_runs,
        bt.code AS bat_code,
        bt.name AS bat_name,
        bwt.code AS bowl_code,
        bwt.name AS bowl_name,
        COUNT(d.id) FILTER (WHERE d.batting_runs = 4)::bigint AS fours,
        COUNT(d.id) FILTER (WHERE d.batting_runs = 6)::bigint AS sixes
      FROM innings i
      JOIN teams bt ON bt.id = i.batting_team_id
      JOIN teams bwt ON bwt.id = i.bowling_team_id
      LEFT JOIN ball_deliveries d ON d.innings_id = i.id
      WHERE i.id = ANY(${missingCompletedInningsIds}::uuid[])
      GROUP BY
        i.id, i.innings_number, i.total_runs, i.wickets, i.legal_balls,
        i.extras_total, i.wides, i.no_balls, i.byes, i.leg_byes, i.target_runs,
        bt.code, bt.name, bwt.code, bwt.name
    `;
    for (const r of statRows) {
      let marginText: string | null = null;
      if (r.innings_number === 2 && r.target_runs !== null) {
        const firstInningsRuns = r.target_runs - 1;
        if (r.total_runs >= r.target_runs) {
          const wktsLeft = Math.max(0, 10 - r.wickets);
          marginText = `${r.bat_code} won by ${wktsLeft} wicket${wktsLeft === 1 ? '' : 's'}`;
        } else if (r.total_runs === firstInningsRuns) {
          marginText = 'Match tied';
        } else {
          const runMargin = firstInningsRuns - r.total_runs;
          marginText = `${r.bowl_code} won by ${runMargin} run${runMargin === 1 ? '' : 's'}`;
        }
      }
      matchStatsByInningsId.set(r.innings_id, {
        battingTeam: { code: r.bat_code, name: r.bat_name },
        bowlingTeam: { code: r.bowl_code, name: r.bowl_name },
        totalRuns: r.total_runs,
        wickets: r.wickets,
        legalBalls: r.legal_balls,
        maxOvers: match.maxOvers,
        overs: formatOvers(r.legal_balls),
        runRate: roundRate(calculateCurrentRunRate(r.total_runs, r.legal_balls)),
        extras: {
          total: r.extras_total,
          wides: r.wides,
          noBalls: r.no_balls,
          byes: r.byes,
          legByes: r.leg_byes,
        },
        boundaries: {
          fours: Number(r.fours),
          sixes: Number(r.sixes),
        },
        targetRuns: r.target_runs,
        marginText,
      });
    }
  }

  const entries: InningsSummaryApiEntry[] = inningsRows.map((inn) => {
    const summary = summaryByInningsId.get(inn.id) ?? null;
    const job = jobByDedupe.get(buildInningsSummaryDedupeKey(inn.id)) ?? null;
    let status: InningsSummaryEntryStatus;
    if (summary) {
      status = 'COMPLETED';
    } else if (inn.status === 'LIVE') {
      status = 'PENDING';
    } else if (!job) {
      status = 'UNAVAILABLE';
    } else if (job.status === 'FAILED') {
      status = 'FAILED';
    } else if (job.status === 'PROCESSING') {
      status = 'PROCESSING';
    } else if (job.last_error?.startsWith('BUDGET_') || job.last_error === 'AI_RATE_LIMITED') {
      status = 'UNAVAILABLE';
    } else {
      status = 'PENDING';
    }
    const isNoJob = inn.status === 'COMPLETED' && !summary && !job;
    return {
      inningsNumber: inn.innings_number === 2 ? 2 : 1,
      inningsId: inn.id,
      inningsStatus: inn.status,
      status,
      errorCode: summary ? null : (job?.last_error ?? (isNoJob ? 'NO_SUMMARY_JOB' : null)),
      attempts: job?.attempts ?? 0,
      maxAttempts: job?.max_attempts ?? 0,
      summary,
      matchStats: summary ? null : (matchStatsByInningsId.get(inn.id) ?? null),
    };
  });

  return {
    status: 'OK',
    data: {
      matchId,
      cycleNumber: cycle.cycle_number,
      cycleStatus: cycle.status,
      summaries: entries,
    },
  };
}

/**
 * Returns the latest `innings_summaries.generated_at` cursor (microsecond ISO precision) for
 * independent WebSocket reconciliation recovery after transient Redis or publish failures.
 */
export async function getLatestInningsSummaryCursorTs(
  prisma: PrismaClient,
  matchId: string,
): Promise<string | null> {
  const rows = await prisma.$queryRaw<Array<{ cursor_ts: string | null }>>`
    SELECT to_char(MAX(generated_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts
    FROM innings_summaries
    WHERE match_id = ${matchId}
  `;
  return rows[0]?.cursor_ts ?? null;
}

/** Fetches persisted innings summaries committed at or after `sinceCursorTs` (bounded overlap). */
export async function fetchInningsSummariesUpdatedSince(
  prisma: PrismaClient,
  matchId: string,
  sinceCursorTs: string | null,
  limit = 50,
): Promise<Array<{ dto: InningsSummaryDto; cursorTs: string }>> {
  const safeLimit = Math.max(1, Math.min(100, limit));
  type RowWithCursor = SummarySqlRow & { cursor_ts: string };
  const rows = sinceCursorTs
    ? await prisma.$queryRaw<RowWithCursor[]>`
        SELECT
          s.id, s.match_id, s.match_cycle_id, mc.cycle_number, s.innings_id,
          s.innings_number, s.terminal_seq, s.highlights, s.snapshot,
          s.provider, s.model, s.generated_at,
          to_char(s.generated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts
        FROM innings_summaries s
        JOIN match_cycles mc ON mc.id = s.match_cycle_id
        WHERE s.match_id = ${matchId}
          AND s.generated_at >= ${sinceCursorTs}::timestamptz
        ORDER BY s.generated_at ASC, s.id ASC
        LIMIT ${safeLimit}
      `
    : await prisma.$queryRaw<RowWithCursor[]>`
        SELECT
          s.id, s.match_id, s.match_cycle_id, mc.cycle_number, s.innings_id,
          s.innings_number, s.terminal_seq, s.highlights, s.snapshot,
          s.provider, s.model, s.generated_at,
          to_char(s.generated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts
        FROM innings_summaries s
        JOIN match_cycles mc ON mc.id = s.match_cycle_id
        WHERE s.match_id = ${matchId}
        ORDER BY s.generated_at ASC, s.id ASC
        LIMIT ${safeLimit}
      `;
  return rows.map((r) => ({ dto: mapSummaryRow(r), cursorTs: r.cursor_ts }));
}
