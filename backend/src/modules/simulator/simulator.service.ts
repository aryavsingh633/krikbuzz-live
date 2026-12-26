import { performance } from 'node:perf_hooks';
import type { PrismaClient } from '../../generated/prisma/client.js';
import {
  applyDelivery,
  calculateMatchResult,
  createInningsState,
  prepareSecondInnings,
  toSafeSeqNumber,
  verifyInningsInvariants,
  type MatchResultOutcome,
} from '../scoring/index.js';
import {
  buildCommentaryContext,
  enqueueCommentaryJobInTx,
} from '../commentary/index.js';
import { enqueueInningsSummaryJobInTx } from '../innings-summary/index.js';
import {
  buildWicketNotificationPayload,
  enqueueWicketPushJobInTx,
} from '../push/index.js';
import {
  settlePredictionsForOver,
  voidUnplayedPendingPredictions,
} from '../predictions/predictions.settlement.js';
import { DEFAULT_TX_MAX_WAIT_MS, DEFAULT_TX_TIMEOUT_MS } from './simulator.config.js';
import { generateNextDelivery } from './simulator.generator.js';
import { verifyLeaseInTransaction } from './simulator.lease.js';
import { toBallDeliveryCreateData, toDbPredictionBucket } from './simulator.persistence.js';
import { recoverActiveMatchContext } from './simulator.recovery.js';
import type {
  ActiveMatchContext,
  CommittedDeliveryEvent,
  DeliveryCommittedListener,
  StepDeliveryOptions,
  StepDeliveryResult,
} from './simulator.types.js';

export class LeaseLostError extends Error {
  constructor(matchId: string) {
    super(`Simulator lease lost or stale fencing epoch for match "${matchId}"`);
    this.name = 'LeaseLostError';
  }
}

export class MatchNotFoundError extends Error {
  constructor(matchId: string) {
    super(`Match "${matchId}" not found`);
    this.name = 'MatchNotFoundError';
  }
}

export class MatchCompletedError extends Error {
  constructor(matchId: string) {
    super(`Match "${matchId}" has completed its current cycle`);
    this.name = 'MatchCompletedError';
  }
}

export class CycleAlreadyActiveError extends Error {
  constructor(matchId: string) {
    super(`Match "${matchId}" already has a live cycle`);
    this.name = 'CycleAlreadyActiveError';
  }
}

export class StaleStateError extends Error {
  constructor(expected: bigint, actual: bigint) {
    super(`Expected lastSeq ${expected.toString()}, but DB has ${actual.toString()}`);
    this.name = 'StaleStateError';
  }
}

export class OverResultConflictError extends Error {
  constructor(inningsId: string, overNumber: number, detail: string) {
    super(
      `Conflicting existing over_results row for innings=${inningsId} over=${overNumber}: ${detail}`,
    );
    this.name = 'OverResultConflictError';
  }
}

/**
 * Coordinates authoritative transactional delivery processing for a single match.
 * - Uses consistent lock ordering: ALWAYS lock `matches` row FOR UPDATE first.
 * - Verifies simulator lease + fencing epoch INSIDE the delivery transaction.
 * - Caches active InningsState for O(P) incremental scoring, updating cache ONLY after commit.
 * - Emits post-commit listener events strictly after commit (never rolls back on listener error).
 */
export interface SimulatorCommentaryOptions {
  enabled: boolean;
  maxAttempts: number;
  maxPendingBacklog: number;
}

export interface SimulatorSummaryOptions {
  enabled: boolean;
  maxAttempts: number;
}

export interface SimulatorPushOptions {
  enabled: boolean;
  maxAttempts: number;
  expiryMs?: number;
}

export interface SimulatorLifecycleOptions {
  /** True loops indefinitely into a new cycle; false halts after completing the active cycle. */
  autoRestartOnComplete?: boolean;
}

export class SimulatorService {
  private cachedContext: ActiveMatchContext | null = null;
  private readonly listeners: Set<DeliveryCommittedListener> = new Set();
  private lastBacklogWarnMs = 0;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly matchId: string,
    private readonly commentaryOptions?: SimulatorCommentaryOptions,
    private readonly summaryOptions?: SimulatorSummaryOptions,
    private readonly pushOptions?: SimulatorPushOptions,
    private readonly lifecycleOptions?: SimulatorLifecycleOptions,
  ) {}

  private get autoRestartOnComplete(): boolean {
    return this.lifecycleOptions?.autoRestartOnComplete ?? true;
  }

  onDeliveryCommitted(listener: DeliveryCommittedListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Clears cached state so the next step/recovery reloads authoritatively from PostgreSQL. */
  invalidateCache(): void {
    this.cachedContext = null;
  }

  async recover(): Promise<ActiveMatchContext> {
    const context = await this.prisma.$transaction(
      (tx) => recoverActiveMatchContext(tx, this.matchId),
      { maxWait: DEFAULT_TX_MAX_WAIT_MS, timeout: DEFAULT_TX_TIMEOUT_MS },
    );
    this.cachedContext = context;
    return context;
  }

  async stepDelivery(options: StepDeliveryOptions = {}): Promise<StepDeliveryResult> {
    const txStart = performance.now();
    let txResult: {
      event: CommittedDeliveryEvent;
      nextContext: ActiveMatchContext;
      nextInningsCreated: boolean;
      nextCycleCreated: boolean;
    };

    try {
      txResult = await this.prisma.$transaction(
        async (tx) => {
          // 1. Always lock the authoritative matches row first (consistent deadlock-free order).
          const lockedRows = await tx.$queryRaw<
            Array<{ id: string; last_seq: bigint; current_cycle_id: string | null }>
          >`
            SELECT id, last_seq, current_cycle_id
            FROM matches
            WHERE id = ${this.matchId}
            FOR UPDATE
          `;
          const lockedMatch = lockedRows[0];
          if (!lockedMatch) {
            throw new MatchNotFoundError(this.matchId);
          }

          // 2. For background simulator ticks, verify ownership + fencing epoch INSIDE this tx.
          if (options.lease) {
            const validLease = await verifyLeaseInTransaction(
              tx,
              this.matchId,
              options.lease.ownerId,
              options.lease.fencingEpoch,
            );
            if (!validLease) {
              throw new LeaseLostError(this.matchId);
            }
          }

          // 3. Optional optimistic sequence guard.
          if (
            options.expectedLastSeq !== undefined &&
            lockedMatch.last_seq !== options.expectedLastSeq
          ) {
            throw new StaleStateError(options.expectedLastSeq, lockedMatch.last_seq);
          }

          // 4. Use cached active state only when lastSeq matches DB; otherwise recover from DB.
          if (lockedMatch.current_cycle_id) {
            const cycleRows = await tx.$queryRaw<Array<{ status: 'LIVE' | 'COMPLETED' }>>`
              SELECT status FROM match_cycles WHERE id = ${lockedMatch.current_cycle_id}::uuid LIMIT 1
            `;
            if (cycleRows[0]?.status === 'COMPLETED') {
              throw new MatchCompletedError(this.matchId);
            }
          }

          let ctx = this.cachedContext;
          if (
            !ctx ||
            ctx.lastSeq !== lockedMatch.last_seq ||
            ctx.cycleId !== lockedMatch.current_cycle_id ||
            ctx.inningsState.status !== 'LIVE'
          ) {
            ctx = await recoverActiveMatchContext(tx, this.matchId);
          }
          if (ctx.inningsState.status !== 'LIVE') {
            throw new MatchCompletedError(this.matchId);
          }

          // 5. Allocate next monotonic permanent sequence (never resets across innings/cycles).
          const nextSeq = lockedMatch.last_seq + 1n;
          const safeSeq = toSafeSeqNumber(nextSeq);

          // 6. Generate & score delivery using Phase 3 pure scoring engine.
          const generated = options.deliveryGenerator
            ? options.deliveryGenerator(ctx.inningsState)
            : generateNextDelivery(ctx.inningsState, options.random);
          const deliveryInput = { ...generated.input, seq: nextSeq };
          const outcome = applyDelivery(ctx.inningsState, deliveryInput);
          verifyInningsInvariants(outcome.state);

          // 7. Persist immutable BallDelivery row with lossless Phase 4 fields.
          const now = new Date();
          const savedDelivery = await tx.ballDelivery.create({
            data: toBallDeliveryCreateData({
              matchId: this.matchId,
              matchCycleId: ctx.cycleId,
              inningsId: ctx.inningsId,
              seq: nextSeq,
              delivery: outcome.delivery,
              completedRuns: generated.completedRuns,
              incomingBatterId: generated.incomingBatterId,
            }),
            select: { id: true },
          });

          // 7b. Enqueue idempotent AI commentary job inside this same transaction when enabled.
          // ZERO LLM calls happen here — rollback automatically discards the job.
          if (this.commentaryOptions?.enabled) {
            const commentaryPayload = buildCommentaryContext({
              matchId: this.matchId,
              ballDeliveryId: savedDelivery.id,
              seq: safeSeq,
              cycleNumber: ctx.cycleNumber,
              inningsNumber: ctx.inningsNumber,
              delivery: outcome.delivery,
              stateBefore: ctx.inningsState,
              stateAfter: outcome.state,
            });
            const enqueued = await enqueueCommentaryJobInTx(tx, commentaryPayload, {
              maxAttempts: this.commentaryOptions.maxAttempts,
              maxPendingBacklog: this.commentaryOptions.maxPendingBacklog,
            });
            if (!enqueued && Date.now() - this.lastBacklogWarnMs > 30_000) {
              this.lastBacklogWarnMs = Date.now();
              console.warn(
                `[simulator] Commentary job durably deferred due to active backlog cap (match=${this.matchId}, seq=${safeSeq}, maxPendingBacklog=${this.commentaryOptions.maxPendingBacklog})`,
              );
            }
          }

          // 7c. Enqueue exactly one durable wicket push notification job INSIDE this same tx.
          //     Covers every valid wicket type (including run-outs on illegal deliveries).
          //     Rolls back atomically if the transaction fails; ZERO AI or network calls here.
          if (this.pushOptions?.enabled && outcome.delivery.isWicket && outcome.delivery.wicketType) {
            const dismissedId = outcome.delivery.dismissedPlayerId ?? outcome.delivery.batterId;
            const dismissedPlayer = ctx.inningsState.battingTeam.players.find((p) => p.id === dismissedId);
            const wicketPayload = buildWicketNotificationPayload({
              matchId: this.matchId,
              cycleNumber: ctx.cycleNumber,
              seq: safeSeq,
              battingTeamCode: outcome.state.battingTeam.code,
              dismissedBatterName: dismissedPlayer?.name ?? 'Batter',
              wicketType: outcome.delivery.wicketType,
              scoreRunsAfter: outcome.state.totalRuns,
              wicketsAfter: outcome.state.wickets,
              legalBallsAfter: outcome.state.legalBalls,
              timestampIso: now.toISOString(),
            });
            await enqueueWicketPushJobInTx(tx, {
              matchId: this.matchId,
              matchCycleId: ctx.cycleId,
              ballDeliveryId: savedDelivery.id,
              seq: nextSeq,
              payload: wicketPayload,
              maxAttempts: this.pushOptions.maxAttempts,
              expiryMs: this.pushOptions.expiryMs,
            });
          }

          // 8. Persist updated active Innings aggregates.
          await tx.innings.update({
            where: { id: ctx.inningsId },
            data: {
              status: outcome.inningsCompleted ? 'COMPLETED' : 'LIVE',
              totalRuns: outcome.state.totalRuns,
              wickets: outcome.state.wickets,
              legalBalls: outcome.state.legalBalls,
              extrasTotal: outcome.state.extras.total,
              wides: outcome.state.extras.wides,
              noBalls: outcome.state.extras.noBalls,
              byes: outcome.state.extras.byes,
              legByes: outcome.state.extras.legByes,
              strikerId: outcome.state.strikerId,
              nonStrikerId: outcome.state.nonStrikerId,
              currentBowlerId: outcome.state.currentBowlerId,
              previousBowlerId: outcome.state.previousBowlerId,
              isFreeHit: outcome.state.freeHit,
              completedAt: outcome.inningsCompleted ? now : null,
            },
          });

          // 9. Persist completed or VOIDED over result idempotently AND detect conflicting rows.
          // Using ON CONFLICT DO NOTHING + explicit equality check avoids silently ignoring
          // a corrupted or mismatched existing over_results record (unlike blind skipDuplicates).
          const overToSave = outcome.completedOver ?? outcome.voidedOver;
          let settledOver: CommittedDeliveryEvent['settledOver'] = null;
          if (overToSave) {
            const expectedDbBucket = toDbPredictionBucket(overToSave.actualBucket);
            const inserted = await tx.$queryRaw<Array<{ id: string }>>`
              INSERT INTO over_results (
                innings_id, match_cycle_id, innings_number, over_number,
                status, total_runs, actual_bucket, settled_at
              )
              VALUES (
                ${ctx.inningsId}::uuid,
                ${ctx.cycleId}::uuid,
                ${overToSave.inningsNumber}::smallint,
                ${overToSave.overNumber}::smallint,
                ${overToSave.status}::"OverResultStatus",
                ${overToSave.totalRuns},
                ${overToSave.actualBucket}::"PredictionBucket",
                ${now}
              )
              ON CONFLICT (innings_id, over_number) DO NOTHING
              RETURNING id
            `;

            if (inserted.length === 0) {
              const existing = await tx.overResult.findUniqueOrThrow({
                where: {
                  inningsId_overNumber: {
                    inningsId: ctx.inningsId,
                    overNumber: overToSave.overNumber,
                  },
                },
              });
              const diffs: string[] = [];
              if (existing.matchCycleId !== ctx.cycleId) {
                diffs.push(`matchCycleId db=${existing.matchCycleId} expected=${ctx.cycleId}`);
              }
              if (existing.inningsNumber !== overToSave.inningsNumber) {
                diffs.push(
                  `inningsNumber db=${existing.inningsNumber} expected=${overToSave.inningsNumber}`,
                );
              }
              if (existing.status !== overToSave.status) {
                diffs.push(`status db=${existing.status} expected=${overToSave.status}`);
              }
              if (existing.totalRuns !== overToSave.totalRuns) {
                diffs.push(`totalRuns db=${existing.totalRuns} expected=${overToSave.totalRuns}`);
              }
              if (existing.actualBucket !== expectedDbBucket) {
                diffs.push(
                  `actualBucket db=${String(existing.actualBucket)} expected=${String(expectedDbBucket)}`,
                );
              }
              if (diffs.length > 0) {
                throw new OverResultConflictError(
                  ctx.inningsId,
                  overToSave.overNumber,
                  diffs.join(', '),
                );
              }
            }

            // Settle predictions atomically inside the SAME transaction as over_results!
            const settlement = await settlePredictionsForOver(tx, {
              matchCycleId: ctx.cycleId,
              inningsNumber: overToSave.inningsNumber,
              overNumber: overToSave.overNumber,
              status: overToSave.status,
              actualBucket: overToSave.actualBucket,
              settledAt: now,
            });
            settledOver = {
              inningsNumber: overToSave.inningsNumber,
              overNumber: overToSave.overNumber,
              status: overToSave.status,
              settledCount: settlement.settledCount,
              voidedCount: settlement.voidedCount,
            };
          }

          // 9b. Terminal cleanup for unplayed overs (ADR-20 expanded window): if this innings
          //     or cycle terminated, void any remaining PENDING predictions for unplayed overs
          //     WITHOUT fabricating OverResult rows and WITHOUT touching valid Innings 2 picks
          //     when only Innings 1 ended.
          if (outcome.inningsCompleted) {
            const extraVoided = await voidUnplayedPendingPredictions(tx, {
              matchCycleId: ctx.cycleId,
              inningsNumber: ctx.inningsNumber,
              voidEntireCycle: ctx.inningsNumber === 2,
              settledAt: now,
            });
            if (extraVoided > 0) {
              settledOver = settledOver
                ? { ...settledOver, voidedCount: settledOver.voidedCount + extraVoided }
                : {
                    inningsNumber: ctx.inningsNumber,
                    overNumber: outcome.delivery.overNumber,
                    status: 'VOIDED',
                    settledCount: 0,
                    voidedCount: extraVoided,
                  };
            }

            // 9c. Enqueue exactly one durable AI innings summary job inside this same tx.
            //     Rolls back atomically if the delivery fails (zero orphan summary jobs).
            //     Never blocks the next innings or match cycle on AI generation.
            if (this.summaryOptions?.enabled ?? true) {
              await enqueueInningsSummaryJobInTx(
                tx,
                {
                  matchId: this.matchId,
                  matchCycleId: ctx.cycleId,
                  cycleNumber: ctx.cycleNumber,
                  inningsId: ctx.inningsId,
                  inningsNumber: ctx.inningsNumber === 2 ? 2 : 1,
                  terminalSeq: safeSeq,
                },
                { maxAttempts: this.summaryOptions?.maxAttempts ?? 3 },
              );
            }
          }

          let nextInningsCreated = false;
          let nextCycleCreated = false;
          let matchCompleted = false;
          let matchResult: MatchResultOutcome | null = null;
          let nextContext: ActiveMatchContext = {
            ...ctx,
            lastSeq: nextSeq,
            inningsState: outcome.state,
          };

          // 10. Handle innings transition / match completion + immediate next cycle atomically.
          if (outcome.inningsCompleted && ctx.inningsNumber === 1) {
            const nextInningsState = prepareSecondInnings(
              outcome.state,
              outcome.state.bowlingTeam.players[0]!.id,
              outcome.state.bowlingTeam.players[1]!.id,
            );
            const secondInningsRow = await tx.innings.create({
              data: {
                matchCycleId: ctx.cycleId,
                inningsNumber: 2,
                battingTeamId: nextInningsState.battingTeam.id,
                bowlingTeamId: nextInningsState.bowlingTeam.id,
                status: 'LIVE',
                targetRuns: nextInningsState.targetRuns,
                strikerId: nextInningsState.strikerId,
                nonStrikerId: nextInningsState.nonStrikerId,
                isFreeHit: false,
              },
            });
            await tx.matchCycle.update({
              where: { id: ctx.cycleId },
              data: { currentInningsNumber: 2 },
            });
            nextInningsCreated = true;
            nextContext = {
              ...ctx,
              lastSeq: nextSeq,
              inningsId: secondInningsRow.id,
              inningsNumber: 2,
              firstInningsTotalRuns: outcome.state.totalRuns,
              inningsState: nextInningsState,
            };
          } else if (outcome.inningsCompleted && ctx.inningsNumber === 2) {
            // Build minimal completed firstInnings snapshot solely to compute official MatchResultOutcome.
            const firstInningsStub = createInningsState({
              inningsNumber: 1,
              battingTeam: outcome.state.bowlingTeam,
              bowlingTeam: outcome.state.battingTeam,
              strikerId: outcome.state.bowlingTeam.players[0]!.id,
              nonStrikerId: outcome.state.bowlingTeam.players[1]!.id,
              config: outcome.state.config,
            });
            const completedFirst = {
              ...firstInningsStub,
              status: 'COMPLETED' as const,
              totalRuns: ctx.firstInningsTotalRuns ?? 0,
            };
            matchResult = calculateMatchResult(completedFirst, outcome.state);
            matchCompleted = true;

            const winnerTeamId =
              matchResult.status === 'WIN_BY_RUNS' || matchResult.status === 'WIN_BY_WICKETS'
                ? matchResult.winnerTeamId
                : null;
            const summary =
              matchResult.status === 'IN_PROGRESS' ? null : matchResult.summary;

            await tx.matchCycle.update({
              where: { id: ctx.cycleId },
              data: {
                status: 'COMPLETED',
                winnerTeamId,
                resultSummary: summary,
                completedAt: now,
              },
            });

            if (this.autoRestartOnComplete) {
              // Start the next internal cycle immediately under the permanent match ID (alternate batting first).
              const nextCycleNumber = ctx.cycleNumber + 1;
              const nextBattingFirst =
                nextCycleNumber % 2 === 1 ? ctx.teamA : ctx.teamB;
              const nextBowlingFirst =
                nextBattingFirst.id === ctx.teamA.id ? ctx.teamB : ctx.teamA;

              const newCycle = await tx.matchCycle.create({
                data: {
                  matchId: this.matchId,
                  cycleNumber: nextCycleNumber,
                  status: 'LIVE',
                  currentInningsNumber: 1,
                  tossWinnerTeamId: nextBattingFirst.id,
                  battingFirstTeamId: nextBattingFirst.id,
                },
              });

              const newInningsState = createInningsState({
                inningsNumber: 1,
                battingTeam: nextBattingFirst,
                bowlingTeam: nextBowlingFirst,
                strikerId: nextBattingFirst.players[0]!.id,
                nonStrikerId: nextBattingFirst.players[1]!.id,
                config: outcome.state.config,
              });

              const newInningsRow = await tx.innings.create({
                data: {
                  matchCycleId: newCycle.id,
                  inningsNumber: 1,
                  battingTeamId: newInningsState.battingTeam.id,
                  bowlingTeamId: newInningsState.bowlingTeam.id,
                  status: 'LIVE',
                  strikerId: newInningsState.strikerId,
                  nonStrikerId: newInningsState.nonStrikerId,
                  isFreeHit: false,
                },
              });

              await tx.match.update({
                where: { id: this.matchId },
                data: {
                  lastSeq: nextSeq,
                  currentCycleId: newCycle.id,
                },
              });

              nextCycleCreated = true;
              nextContext = {
                ...ctx,
                lastSeq: nextSeq,
                cycleId: newCycle.id,
                cycleNumber: nextCycleNumber,
                inningsId: newInningsRow.id,
                inningsNumber: 1,
                firstInningsTotalRuns: null,
                inningsState: newInningsState,
              };
            } else {
              // Stop-after-complete mode: preserve final result & history and disable auto-simulation
              // persistently so backend restarts never resume a completed match.
              await tx.match.update({
                where: { id: this.matchId },
                data: {
                  lastSeq: nextSeq,
                  simEnabled: false,
                },
              });
              nextCycleCreated = false;
              nextContext = {
                ...ctx,
                lastSeq: nextSeq,
                inningsState: outcome.state,
              };
            }
          }

          if (!nextCycleCreated && !matchCompleted) {
            await tx.match.update({
              where: { id: this.matchId },
              data: { lastSeq: nextSeq },
            });
          }

          const event: CommittedDeliveryEvent = {
            type: 'ball',
            matchId: this.matchId,
            seq: safeSeq,
            cycleNumber: ctx.cycleNumber,
            inningsNumber: ctx.inningsNumber,
            delivery: outcome.delivery,
            completedOver: outcome.completedOver,
            voidedOver: outcome.voidedOver,
            inningsCompleted: outcome.inningsCompleted,
            matchCompleted,
            matchResult,
            battingTeamCode: outcome.state.battingTeam.code,
            bowlingTeamCode: outcome.state.bowlingTeam.code,
            targetRuns: outcome.state.targetRuns,
            maxOvers: ctx.maxOvers,
            createdAt: now.toISOString(),
            commentary: null,
            settledOver,
          };

          return { event, nextContext, nextInningsCreated, nextCycleCreated };
        },
        { maxWait: DEFAULT_TX_MAX_WAIT_MS, timeout: DEFAULT_TX_TIMEOUT_MS },
      );
    } catch (err) {
      // Clear cached state after any failure/ambiguous commit so next tick reloads from DB.
      this.cachedContext = null;
      throw err;
    }

    // Update in-memory cache ONLY after PostgreSQL commit succeeded.
    this.cachedContext = txResult.nextContext;
    const txDurationMs = Number((performance.now() - txStart).toFixed(2));

    // Notify post-commit subscribers asynchronously & non-blockingly so slow, throwing, or
    // rejecting subscribers can never roll back a commit, stall the next tick, or trigger
    // unhandled promise rejections. (Phase 5 WS hub backs this with DB reconciliation.)
    const snapshot = [...this.listeners];
    for (const listener of snapshot) {
      void Promise.resolve()
        .then(() => listener(txResult.event))
        .catch((listenerErr: unknown) => {
          console.error(
            '[simulator] Post-commit listener failed:',
            listenerErr instanceof Error ? listenerErr.message : 'Unknown error',
          );
        });
    }

    return {
      event: txResult.event,
      nextCycleCreated: txResult.nextCycleCreated,
      nextInningsCreated: txResult.nextInningsCreated,
      txDurationMs,
    };
  }

  /**
   * Explicitly starts a new match cycle for a completed match (admin restart).
   * - Serializes on `matches FOR UPDATE` so concurrent restart requests never create duplicate cycles.
   * - Refuses with CycleAlreadyActiveError when the current cycle is still LIVE.
   * - Preserves all completed cycles, deliveries, predictions, chat, and monotonic `last_seq`.
   */
  async startNextCycle(): Promise<{
    cycleId: string;
    cycleNumber: number;
    inningsId: string;
    battingTeamCode: string;
    bowlingTeamCode: string;
    lastSeq: number;
  }> {
    const txRes = await this.prisma.$transaction(
      async (tx) => {
        const lockedRows = await tx.$queryRaw<
          Array<{
            id: string;
            last_seq: bigint;
            current_cycle_id: string | null;
            max_overs: number;
            team_a_id: string;
            team_b_id: string;
            is_simulated: boolean;
          }>
        >`
          SELECT id, last_seq, current_cycle_id, max_overs, team_a_id, team_b_id, is_simulated
          FROM matches
          WHERE id = ${this.matchId}
          FOR UPDATE
        `;
        const lockedMatch = lockedRows[0];
        if (!lockedMatch) {
          throw new MatchNotFoundError(this.matchId);
        }

        if (lockedMatch.current_cycle_id) {
          const cycleRow = await tx.matchCycle.findUnique({
            where: { id: lockedMatch.current_cycle_id },
            select: { status: true },
          });
          if (cycleRow?.status === 'LIVE') {
            throw new CycleAlreadyActiveError(this.matchId);
          }
        }

        const teamA = await tx.team.findUniqueOrThrow({
          where: { id: lockedMatch.team_a_id },
          include: { players: { orderBy: { battingOrder: 'asc' } } },
        });
        const teamB = await tx.team.findUniqueOrThrow({
          where: { id: lockedMatch.team_b_id },
          include: { players: { orderBy: { battingOrder: 'asc' } } },
        });

        const maxCycle = await tx.matchCycle.aggregate({
          where: { matchId: this.matchId },
          _max: { cycleNumber: true },
        });
        const nextCycleNumber = (maxCycle._max.cycleNumber ?? 0) + 1;

        const rosterA = {
          id: teamA.id,
          code: teamA.code,
          name: teamA.name,
          shortName: teamA.shortName,
          players: teamA.players.map((p) => ({
            id: p.id,
            name: p.name,
            role: p.role,
            battingOrder: p.battingOrder,
            canBowl: p.canBowl,
          })),
        };
        const rosterB = {
          id: teamB.id,
          code: teamB.code,
          name: teamB.name,
          shortName: teamB.shortName,
          players: teamB.players.map((p) => ({
            id: p.id,
            name: p.name,
            role: p.role,
            battingOrder: p.battingOrder,
            canBowl: p.canBowl,
          })),
        };

        const battingFirst = nextCycleNumber % 2 === 1 ? rosterA : rosterB;
        const bowlingFirst = battingFirst.id === rosterA.id ? rosterB : rosterA;

        const newCycle = await tx.matchCycle.create({
          data: {
            matchId: this.matchId,
            cycleNumber: nextCycleNumber,
            status: 'LIVE',
            currentInningsNumber: 1,
            tossWinnerTeamId: battingFirst.id,
            battingFirstTeamId: battingFirst.id,
          },
        });

        const newInningsState = createInningsState({
          inningsNumber: 1,
          battingTeam: battingFirst,
          bowlingTeam: bowlingFirst,
          strikerId: battingFirst.players[0]!.id,
          nonStrikerId: battingFirst.players[1]!.id,
          config: {
            maxOvers: lockedMatch.max_overs,
            maxWickets: Math.min(10, battingFirst.players.length - 1),
            legalBallsPerOver: 6,
            maxOversPerBowler: Math.max(1, Math.ceil(lockedMatch.max_overs / 5)),
          },
        });

        const newInnings = await tx.innings.create({
          data: {
            matchCycleId: newCycle.id,
            inningsNumber: 1,
            battingTeamId: battingFirst.id,
            bowlingTeamId: bowlingFirst.id,
            status: 'LIVE',
            strikerId: newInningsState.strikerId,
            nonStrikerId: newInningsState.nonStrikerId,
            isFreeHit: false,
          },
        });

        await tx.match.update({
          where: { id: this.matchId },
          data: {
            currentCycleId: newCycle.id,
            simEnabled: true,
          },
        });

        const nextContext: ActiveMatchContext = {
          matchId: this.matchId,
          isSimulated: lockedMatch.is_simulated,
          maxOvers: lockedMatch.max_overs,
          lastSeq: lockedMatch.last_seq,
          cycleId: newCycle.id,
          cycleNumber: nextCycleNumber,
          inningsId: newInnings.id,
          inningsNumber: 1,
          teamA: rosterA,
          teamB: rosterB,
          firstInningsTotalRuns: null,
          inningsState: newInningsState,
        };

        return {
          nextContext,
          result: {
            cycleId: newCycle.id,
            cycleNumber: nextCycleNumber,
            inningsId: newInnings.id,
            battingTeamCode: battingFirst.code,
            bowlingTeamCode: bowlingFirst.code,
            lastSeq: toSafeSeqNumber(lockedMatch.last_seq),
          },
        };
      },
      { maxWait: DEFAULT_TX_MAX_WAIT_MS, timeout: DEFAULT_TX_TIMEOUT_MS },
    );

    this.cachedContext = txRes.nextContext;
    return txRes.result;
  }
}
