import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { WebSocket } from 'ws';
import type { PrismaClient } from '../../generated/prisma/client.js';
import {
  fetchApprovedChatMessagesAfter,
  getLatestApprovedChatCursor,
  subtractMsFromCursorTimestamp,
  type ChatBroadcastEvent,
  type ChatHistoryCursor,
} from '../chat/index.js';
import {
  fetchCommentaryUpdatedSince,
  getLatestCommentaryCursorTs,
  type CommentaryBroadcastEvent,
} from '../commentary/index.js';
import {
  fetchInningsSummariesUpdatedSince,
  getLatestInningsSummaryCursorTs,
  type InningsSummaryBroadcastEvent,
} from '../innings-summary/index.js';
import { fetchBallBatch } from '../matches/matches.service.js';
import {
  InProcessEventTransport,
  type RealtimeEventEnvelope,
  type RealtimeEventTransport,
  type TransportMetrics,
} from '../redis/index.js';
import type { SimulatorService } from '../simulator/index.js';
import { MatchPublicationCoordinator } from './websocket.publication.js';
import { ReplaySemaphore, runClientReplay } from './websocket.replay.js';
import { serializeConnectedMessage } from './websocket.serialization.js';
import type {
  PublishedBallEnvelope,
  WsClientRecord,
  WsConfig,
  WsDataAccess,
  WsMetrics,
} from './websocket.types.js';

export function createPrismaWsDataAccess(prisma: PrismaClient): WsDataAccess {
  return {
    async getMatchLastSeq(matchId: string): Promise<bigint | null> {
      const match = await prisma.match.findUnique({
        where: { id: matchId },
        select: { lastSeq: true },
      });
      return match ? match.lastSeq : null;
    },
    fetchBalls(matchId, gtSeq, lteSeq, limit) {
      return fetchBallBatch(prisma, matchId, gtSeq, lteSeq, limit);
    },
    getLatestChatCursor(matchId) {
      return getLatestApprovedChatCursor(prisma, matchId);
    },
    fetchChatMessagesAfter(matchId, after, limit) {
      return fetchApprovedChatMessagesAfter(prisma, matchId, after, limit);
    },
    getLatestCommentaryCursorTs(matchId) {
      return getLatestCommentaryCursorTs(prisma, matchId);
    },
    fetchCommentaryUpdatedSince(matchId, sinceCursorTs, limit) {
      return fetchCommentaryUpdatedSince(prisma, matchId, sinceCursorTs, limit);
    },
    getLatestInningsSummaryCursorTs(matchId) {
      return getLatestInningsSummaryCursorTs(prisma, matchId);
    },
    fetchInningsSummariesUpdatedSince(matchId, sinceCursorTs, limit) {
      return fetchInningsSummariesUpdatedSince(prisma, matchId, sinceCursorTs, limit);
    },
  };
}

/**
 * Manages match-specific WebSocket subscriptions, ordered publication coordinators,
 * PostgreSQL reconciliation sweeps, ping/pong heartbeats, slow-client isolation,
 * bounded replay concurrency, and clean shutdown.
 */
export class WebSocketHub {
  private readonly rooms: Map<string, Set<WsClientRecord>> = new Map();
  private readonly coordinators: Map<string, MatchPublicationCoordinator> = new Map();
  private readonly attachedSimulatorMatches: Set<string> = new Set();
  private readonly simulatorUnsubs: Array<() => void> = [];
  private readonly replaySemaphore: ReplaySemaphore;
  private readonly activeReplayTasks: Set<Promise<void>> = new Set();
  // Chat & commentary recovery state is completely independent of cricket delivery sequences.
  private readonly lastChatCursors: Map<string, ChatHistoryCursor | null> = new Map();
  private readonly recentChatIds: Map<string, Set<string>> = new Map();
  private readonly chatReconcileInFlight: Set<string> = new Set();
  private readonly lastCommentaryCursors: Map<string, string | null> = new Map();
  private readonly recentCommentarySeqs: Map<string, Set<number>> = new Map();
  private readonly commentaryReconcileInFlight: Set<string> = new Set();
  private readonly recentSummaryIds: Map<string, Set<string>> = new Map();
  private readonly lastSummaryCursors: Map<string, string | null> = new Map();
  private readonly summaryReconcileInFlight: Set<string> = new Set();

  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reconcileTimer: NodeJS.Timeout | null = null;
  private chatReconcileTimer: NodeJS.Timeout | null = null;
  private closing = false;
  private totalConnections = 0;

  // Lightweight counters (no external observability framework).
  private acceptedUpgrades = 0;
  private rejectedUpgrades = 0;
  private liveDeliveriesPublished = 0;
  private replayedDeliveries = 0;
  private duplicatesIgnored = 0;
  private sequenceGapsRecovered = 0;
  private reconciliationRuns = 0;
  private reconciliationRecoveries = 0;
  private reconciliationErrors = 0;
  private slowClientDisconnects = 0;
  private heartbeatTimeouts = 0;
  private lastReplayDurationMs: number | null = null;
  private lastBroadcastDurationMs: number | null = null;

  private readonly transport: RealtimeEventTransport;

  constructor(
    private readonly dataAccess: WsDataAccess,
    private readonly config: WsConfig,
    transport?: RealtimeEventTransport,
  ) {
    this.replaySemaphore = new ReplaySemaphore(config.maxConcurrentReplays);
    this.transport = transport ?? new InProcessEventTransport();
  }

  getTransportMetrics(): TransportMetrics {
    return this.transport.getMetrics();
  }

  /**
   * Starts the cross-instance event subscription (no-op in local single-instance mode).
   * Should be awaited before accepting connections when running with Redis Pub/Sub.
   */
  async startTransport(): Promise<void> {
    await this.transport.start((event) => {
      this.handleRemoteEvent(event);
    });
  }

  private handleRemoteEvent(event: RealtimeEventEnvelope): void {
    if (this.closing) return;
    switch (event.type) {
      case 'ball':
        // Sequence hint only — MatchPublicationCoordinator fetches canonical BallDto from
        // PostgreSQL, deduplicates repeats, and recovers out-of-order/missed hints.
        void this.notifyCommittedDelivery(event.matchId, BigInt(event.seq));
        break;
      case 'leaderboard.updated':
        this.broadcastNonBallEvent(event.matchId, {
          type: 'leaderboard.updated',
          matchId: event.matchId,
          cycleNumber: event.cycleNumber,
          innings: event.innings,
          over: event.over,
          status: event.status,
          settledThroughSeq: event.settledThroughSeq,
        });
        break;
      case 'chat':
        this.broadcastChatMessage({
          type: 'chat',
          matchId: event.matchId,
          message: event.message,
        });
        break;
      case 'commentary':
        this.broadcastCommentary({
          type: 'commentary',
          matchId: event.matchId,
          ballSeq: event.ballSeq,
          text: event.text,
          model: event.model ?? 'unknown',
          createdAt: event.createdAt ?? new Date().toISOString(),
        });
        break;
      case 'innings.summary':
        this.broadcastInningsSummary({
          type: 'innings.summary',
          matchId: event.matchId,
          cycleNumber: event.cycleNumber,
          inningsNumber: event.inningsNumber,
          terminalSeq: event.terminalSeq,
          summary: event.summary,
        });
        break;
    }
  }

  get isClosing(): boolean {
    return this.closing;
  }

  getMetrics(): WsMetrics {
    return {
      activeConnections: this.totalConnections,
      acceptedUpgrades: this.acceptedUpgrades,
      rejectedUpgrades: this.rejectedUpgrades,
      liveDeliveriesPublished: this.liveDeliveriesPublished,
      replayedDeliveries: this.replayedDeliveries,
      duplicatesIgnored: this.duplicatesIgnored,
      sequenceGapsRecovered: this.sequenceGapsRecovered,
      reconciliationRuns: this.reconciliationRuns,
      reconciliationRecoveries: this.reconciliationRecoveries,
      reconciliationErrors: this.reconciliationErrors,
      slowClientDisconnects: this.slowClientDisconnects,
      heartbeatTimeouts: this.heartbeatTimeouts,
      lastReplayDurationMs: this.lastReplayDurationMs,
      lastBroadcastDurationMs: this.lastBroadcastDurationMs,
    };
  }

  recordRejectedUpgrade(): void {
    this.rejectedUpgrades += 1;
  }

  canAcceptConnection(): boolean {
    return !this.closing && this.totalConnections < this.config.maxConnections;
  }

  /** Starts periodic heartbeat pings and PostgreSQL reconciliation sweep. */
  start(): void {
    if (this.heartbeatTimer || this.reconcileTimer) return;

    this.heartbeatTimer = setInterval(() => {
      this.runHeartbeatSweep();
    }, this.config.heartbeatIntervalMs);
    this.heartbeatTimer.unref();

    this.reconcileTimer = setInterval(() => {
      this.runReconciliationSweep();
    }, this.config.reconcileIntervalMs);
    this.reconcileTimer.unref();

    // Independent low-frequency chat, commentary & innings summary recovery sweep (never blocks ball replay).
    this.chatReconcileTimer = setInterval(() => {
      for (const matchId of this.rooms.keys()) {
        void this.reconcileChat(matchId);
        void this.reconcileCommentary(matchId);
        void this.reconcileInningsSummaries(matchId);
      }
    }, 5_000);
    this.chatReconcileTimer.unref();
  }

  /**
   * Attaches the hub to a SimulatorService's post-commit hook for immediate low-latency
   * publication. Unsubscribed cleanly during shutdown.
   */
  async attachSimulator(matchId: string, simulatorService: SimulatorService): Promise<void> {
    this.attachedSimulatorMatches.add(matchId);
    await this.ensureCoordinator(matchId);
    const unsub = simulatorService.onDeliveryCommitted((event) => {
      // Deliver locally immediately, then notify peer instances via Redis Pub/Sub (seq hint only).
      void this.transport.publish({
        type: 'ball',
        matchId,
        seq: event.seq,
        publishedAtMs: Date.now(),
      });
      void this.notifyCommittedDelivery(matchId, BigInt(event.seq)).then(() => {
        // Post-commit invalidation for VOIDED/terminal overs (completed 6th-ball overs are
        // already emitted by onBroadcast on every instance so both paths stay in sync).
        if (event.settledOver && event.settledOver.status === 'VOIDED') {
          const lbEvent = {
            type: 'leaderboard.updated' as const,
            matchId,
            cycleNumber: event.cycleNumber,
            innings: event.settledOver.inningsNumber,
            over: event.settledOver.overNumber,
            status: event.settledOver.status,
            settledThroughSeq: event.seq,
          };
          this.broadcastNonBallEvent(matchId, lbEvent);
          void this.transport.publish(lbEvent);
        }
      });
    });
    this.simulatorUnsubs.push(unsub);
  }

  /**
   * Broadcasts a non-ball JSON invalidation event (e.g. `leaderboard.updated`) to LIVE
   * subscribers without allocating or modifying any delivery sequence cursor.
   */
  broadcastNonBallEvent(matchId: string, event: Record<string, unknown>): void {
    if (this.closing) return;
    const room = this.rooms.get(matchId);
    if (!room || room.size === 0) return;

    const payload = JSON.stringify(event);
    for (const client of [...room]) {
      if (client.cancelled || client.state !== 'LIVE' || client.ws.readyState !== 1) {
        continue;
      }
      if (client.ws.bufferedAmount > this.config.maxBufferedBytes) {
        continue;
      }
      try {
        client.ws.send(payload, (err) => {
          if (err) this.cleanupClient(client);
        });
      } catch {
        this.cleanupClient(client);
      }
    }
  }

  /**
   * Broadcasts a persisted AI commentary event to LIVE subscribers without touching cricket
   * delivery sequence cursors. Tracks recent ballSeq values in a bounded FIFO set to avoid
   * redundant duplicates during overlapping commentary reconciliation.
   */
  broadcastCommentary(event: CommentaryBroadcastEvent): void {
    if (this.closing) return;
    this.recordSentCommentarySeq(event.matchId, event.ballSeq);
    this.broadcastNonBallEvent(event.matchId, event as unknown as Record<string, unknown>);
  }

  /** Local broadcast + cross-instance Redis Pub/Sub fan-out for newly persisted commentary. */
  publishCommentary(event: CommentaryBroadcastEvent): void {
    if (this.closing) return;
    this.broadcastCommentary(event);
    void this.transport.publish({
      type: 'commentary',
      matchId: event.matchId,
      ballSeq: event.ballSeq,
      text: event.text,
      model: event.model,
      createdAt: event.createdAt,
    });
  }

  /**
   * Broadcasts a newly persisted innings summary with bounded FIFO deduplication.
   * Never allocates a ball sequence or advances any client replay cursor.
   */
  broadcastInningsSummary(event: InningsSummaryBroadcastEvent): void {
    if (this.closing) return;
    let seen = this.recentSummaryIds.get(event.matchId);
    if (!seen) {
      seen = new Set();
      this.recentSummaryIds.set(event.matchId, seen);
    }
    if (seen.has(event.summary.id)) return;
    seen.add(event.summary.id);
    while (seen.size > 200) {
      const oldest = seen.values().next().value;
      if (oldest === undefined) break;
      seen.delete(oldest);
    }
    this.broadcastNonBallEvent(event.matchId, event as unknown as Record<string, unknown>);
  }

  /** Local broadcast + cross-instance Redis Pub/Sub fan-out for completed innings summaries. */
  publishInningsSummary(event: InningsSummaryBroadcastEvent): void {
    if (this.closing) return;
    this.broadcastInningsSummary(event);
    void this.transport.publish({
      type: 'innings.summary',
      matchId: event.matchId,
      cycleNumber: event.cycleNumber,
      inningsNumber: event.inningsNumber,
      terminalSeq: event.terminalSeq,
      summary: event.summary,
    });
  }

  /**
   * Recovers committed innings summaries whose post-commit WS/Redis publication failed (e.g.,
   * transient Redis outage). Uses a bounded 15s `generated_at` overlap window plus the
   * 200-ID FIFO dedupe set — never touches cricket ball sequence cursors.
   */
  async reconcileInningsSummaries(matchId: string): Promise<number> {
    if (
      this.closing ||
      !this.dataAccess.getLatestInningsSummaryCursorTs ||
      !this.dataAccess.fetchInningsSummariesUpdatedSince ||
      this.summaryReconcileInFlight.has(matchId)
    ) {
      return 0;
    }
    const room = this.rooms.get(matchId);
    if (!room || room.size === 0) return 0;

    const OVERLAP_LOOKBACK_MS = 15_000;
    this.summaryReconcileInFlight.add(matchId);
    try {
      if (!this.lastSummaryCursors.has(matchId)) {
        const latestTs = await this.dataAccess.getLatestInningsSummaryCursorTs(matchId);
        if (this.closing || !this.rooms.has(matchId)) return 0;
        if (latestTs) {
          const seedFrom = subtractMsFromCursorTimestamp(latestTs, OVERLAP_LOOKBACK_MS);
          const recent = await this.dataAccess.fetchInningsSummariesUpdatedSince(matchId, seedFrom, 50);
          let seen = this.recentSummaryIds.get(matchId);
          if (!seen) {
            seen = new Set();
            this.recentSummaryIds.set(matchId, seen);
          }
          for (const rec of recent) seen.add(rec.dto.id);
        }
        this.lastSummaryCursors.set(matchId, latestTs);
        return 0;
      }

      const currentTs = this.lastSummaryCursors.get(matchId) ?? null;
      const sinceTs = currentTs ? subtractMsFromCursorTimestamp(currentTs, OVERLAP_LOOKBACK_MS) : null;
      const rows = await this.dataAccess.fetchInningsSummariesUpdatedSince(matchId, sinceTs, 50);
      if (this.closing || !this.rooms.has(matchId) || rows.length === 0) return 0;

      let emitted = 0;
      let newestTs = currentTs;
      for (const rec of rows) {
        const seen = this.recentSummaryIds.get(matchId);
        if (!seen?.has(rec.dto.id)) {
          this.broadcastInningsSummary({
            type: 'innings.summary',
            matchId: rec.dto.matchId,
            cycleNumber: rec.dto.cycleNumber,
            inningsNumber: rec.dto.inningsNumber,
            terminalSeq: rec.dto.terminalSeq,
            summary: rec.dto,
          });
          emitted += 1;
        }
        if (!newestTs || rec.cursorTs > newestTs) {
          newestTs = rec.cursorTs;
        }
      }
      if (!this.closing && this.rooms.has(matchId) && newestTs) {
        this.lastSummaryCursors.set(matchId, newestTs);
      }
      return emitted;
    } catch {
      return 0;
    } finally {
      this.summaryReconcileInFlight.delete(matchId);
    }
  }

  private recordSentCommentarySeq(matchId: string, ballSeq: number): void {
    let seen = this.recentCommentarySeqs.get(matchId);
    if (!seen) {
      seen = new Set();
      this.recentCommentarySeqs.set(matchId, seen);
    }
    seen.delete(ballSeq);
    seen.add(ballSeq);
    while (seen.size > 1_000) {
      const oldest = seen.values().next().value;
      if (oldest === undefined) break;
      seen.delete(oldest);
    }
  }

  /**
   * Recovers missed persisted AI commentary broadcasts (including older balls whose commentary
   * finished AFTER newer balls' commentary) via a 10-second `created_at` overlap window.
   */
  async reconcileCommentary(matchId: string): Promise<number> {
    if (
      this.closing ||
      !this.dataAccess.getLatestCommentaryCursorTs ||
      !this.dataAccess.fetchCommentaryUpdatedSince ||
      this.commentaryReconcileInFlight.has(matchId)
    ) {
      return 0;
    }

    const room = this.rooms.get(matchId);
    if (!room || room.size === 0) return 0;

    const OVERLAP_LOOKBACK_MS = 10_000;
    this.commentaryReconcileInFlight.add(matchId);
    try {
      if (!this.lastCommentaryCursors.has(matchId)) {
        const latestTs = await this.dataAccess.getLatestCommentaryCursorTs(matchId);
        if (this.closing || !this.rooms.has(matchId)) return 0;
        if (latestTs) {
          const seedFrom = subtractMsFromCursorTimestamp(latestTs, OVERLAP_LOOKBACK_MS);
          const recent = await this.dataAccess.fetchCommentaryUpdatedSince(matchId, seedFrom, 200);
          if (this.closing || !this.rooms.has(matchId)) return 0;
          for (const rec of recent) {
            this.recordSentCommentarySeq(matchId, rec.ballSeq);
          }
        }
        this.lastCommentaryCursors.set(matchId, latestTs);
        return 0;
      }

      const currentTs = this.lastCommentaryCursors.get(matchId) ?? null;
      const sinceTs = currentTs ? subtractMsFromCursorTimestamp(currentTs, OVERLAP_LOOKBACK_MS) : null;
      const rows = await this.dataAccess.fetchCommentaryUpdatedSince(matchId, sinceTs, 200);
      if (this.closing || !this.rooms.has(matchId) || rows.length === 0) return 0;

      let emitted = 0;
      let newestTs = currentTs;
      for (const rec of rows) {
        const seen = this.recentCommentarySeqs.get(matchId);
        if (!seen?.has(rec.ballSeq)) {
          this.broadcastCommentary({
            type: 'commentary',
            matchId: rec.matchId,
            ballSeq: rec.ballSeq,
            text: rec.text,
            model: rec.model,
            createdAt: rec.createdAt,
          });
          emitted += 1;
        }
        if (!newestTs || rec.cursorTs > newestTs) {
          newestTs = rec.cursorTs;
        }
      }
      if (!this.closing && this.rooms.has(matchId) && newestTs) {
        this.lastCommentaryCursors.set(matchId, newestTs);
      }
      return emitted;
    } catch {
      return 0;
    } finally {
      this.commentaryReconcileInFlight.delete(matchId);
    }
  }

  /**
   * Broadcasts a moderation-approved fan chat event to LIVE subscribers without touching
   * cricket ball sequence cursors. Records message ID in a small bounded FIFO set so any
   * concurrent chat reconciliation sweep avoids sending an unnecessary duplicate frame.
   */
  broadcastChatMessage(event: ChatBroadcastEvent): void {
    if (this.closing) return;
    this.recordSentChatId(event.matchId, event.message.id);
    this.broadcastNonBallEvent(event.matchId, event as unknown as Record<string, unknown>);
  }

  /** Local broadcast + cross-instance Redis Pub/Sub fan-out for newly approved fan chat. */
  publishChatMessage(event: ChatBroadcastEvent): void {
    if (this.closing) return;
    this.broadcastChatMessage(event);
    void this.transport.publish({
      type: 'chat',
      matchId: event.matchId,
      message: event.message,
    });
  }

  private recordSentChatId(matchId: string, messageId: string): void {
    let seen = this.recentChatIds.get(matchId);
    if (!seen) {
      seen = new Set();
      this.recentChatIds.set(matchId, seen);
    }
    // Refresh insertion position on repeat observations for accurate LRU-style pruning.
    seen.delete(messageId);
    seen.add(messageId);
    // Bounded memory: 1,000 IDs (~40 KB/room) comfortably covers the 10s MVCC overlap window.
    while (seen.size > 1_000) {
      const oldest = seen.values().next().value;
      if (oldest === undefined) break;
      seen.delete(oldest);
    }
  }

  /**
   * Recovers approved chat messages committed to PostgreSQL whose post-commit WS broadcast
   * failed OR whose concurrent transaction committed after a slightly newer timestamped row
   * (MVCC visibility inversion).
   *
   * Strategy (zero DB migration required):
   * - Uses a bounded 10-second timestamp overlap window behind `lastChatCursors` paired with
   *   a bounded 1,000-ID deduplication set per active room.
   * - Drains up to 5 batches of 100 rows per sweep so large bursts recover quickly without
   *   monopolizing the event loop or touching cricket ball sequence numbers.
   */
  async reconcileChat(matchId: string): Promise<number> {
    if (
      this.closing ||
      !this.dataAccess.getLatestChatCursor ||
      !this.dataAccess.fetchChatMessagesAfter ||
      this.chatReconcileInFlight.has(matchId)
    ) {
      return 0;
    }

    const room = this.rooms.get(matchId);
    if (!room || room.size === 0) return 0;

    const OVERLAP_LOOKBACK_MS = 10_000;
    const BATCH_LIMIT = 100;
    const MAX_BATCHES_PER_SWEEP = 5;
    const ZERO_UUID = '00000000-0000-0000-0000-000000000000';

    this.chatReconcileInFlight.add(matchId);
    try {
      // First observation anchors at the current latest cursor and pre-seeds IDs inside
      // the overlap window so initial historical chat is not re-broadcast as live events.
      if (!this.lastChatCursors.has(matchId)) {
        const latest = await this.dataAccess.getLatestChatCursor(matchId);
        if (this.closing || !this.rooms.has(matchId)) return 0;
        if (latest) {
          const seedFrom: ChatHistoryCursor = {
            timestamp: subtractMsFromCursorTimestamp(latest.timestamp, OVERLAP_LOOKBACK_MS),
            id: ZERO_UUID,
          };
          const recent = await this.dataAccess.fetchChatMessagesAfter(
            matchId,
            seedFrom,
            BATCH_LIMIT * 2,
          );
          if (this.closing || !this.rooms.has(matchId)) return 0;
          for (const rec of recent) {
            this.recordSentChatId(matchId, rec.id);
          }
        }
        this.lastChatCursors.set(matchId, latest);
        return 0;
      }

      const currentCursor = this.lastChatCursors.get(matchId) ?? null;
      let queryAfter: ChatHistoryCursor | null = currentCursor
        ? {
            timestamp: subtractMsFromCursorTimestamp(currentCursor.timestamp, OVERLAP_LOOKBACK_MS),
            id: ZERO_UUID,
          }
        : null;

      let emitted = 0;
      let newestCursor: ChatHistoryCursor | null = currentCursor;

      for (let batchIdx = 0; batchIdx < MAX_BATCHES_PER_SWEEP; batchIdx += 1) {
        const rows = await this.dataAccess.fetchChatMessagesAfter(
          matchId,
          queryAfter,
          BATCH_LIMIT,
        );
        if (this.closing || !this.rooms.has(matchId) || rows.length === 0) break;

        let lastRowCursor: ChatHistoryCursor | null = null;
        for (const record of rows) {
          const seen = this.recentChatIds.get(matchId);
          if (!seen?.has(record.id)) {
            this.broadcastChatMessage({
              type: 'chat',
              matchId: record.matchId,
              message: {
                id: record.id,
                authorName: record.authorName,
                text: record.text,
                createdAt: record.createdAt,
              },
            });
            emitted += 1;
          }
          try {
            const decoded = JSON.parse(
              Buffer.from(record.cursor, 'base64url').toString('utf8'),
            ) as { t?: string; i?: string };
            if (typeof decoded.t === 'string' && typeof decoded.i === 'string') {
              lastRowCursor = { timestamp: decoded.t, id: decoded.i };
              // Track strictly highest seen cursor (overlap never moves cursor backwards).
              if (
                !newestCursor ||
                lastRowCursor.timestamp > newestCursor.timestamp ||
                (lastRowCursor.timestamp === newestCursor.timestamp &&
                  lastRowCursor.id > newestCursor.id)
              ) {
                newestCursor = lastRowCursor;
              }
            }
          } catch {
            // ignore malformed cursor unexpectedly returned by mock
          }
        }

        if (rows.length < BATCH_LIMIT || !lastRowCursor) break;
        queryAfter = lastRowCursor;
      }

      if (!this.closing && this.rooms.has(matchId) && newestCursor) {
        this.lastChatCursors.set(matchId, newestCursor);
      }
      return emitted;
    } catch {
      return 0;
    } finally {
      this.chatReconcileInFlight.delete(matchId);
    }
  }

  /**
   * Ensures a single ordered publication coordinator exists for `matchId`, initialized at
   * the current committed `matches.last_seq`.
   */
  async ensureCoordinator(matchId: string): Promise<MatchPublicationCoordinator | null> {
    const existing = this.coordinators.get(matchId);
    if (existing) return existing;

    const lastSeq = await this.dataAccess.getMatchLastSeq(matchId);
    if (lastSeq === null) return null;

    // Double-check after await to avoid duplicate coordinators under concurrent connects.
    const racing = this.coordinators.get(matchId);
    if (racing) return racing;

    const coordinator = new MatchPublicationCoordinator(
      matchId,
      lastSeq,
      this.dataAccess,
      this.config.replayBatchSize,
      {
        onBroadcast: (id, envelope, durationMs) => {
          this.liveDeliveriesPublished += 1;
          this.lastBroadcastDurationMs = Number(durationMs.toFixed(2));
          this.broadcastEnvelope(id, envelope);
          // Reliable recovery path: also emit lightweight leaderboard invalidation when a
          // completed over's 6th legal ball is broadcast via EITHER immediate publication
          // OR reconciliation recovery (never allocates a ball seq or touches lastBroadcastSeq).
          if (envelope.ball.isLegal && envelope.ball.ballInOver === 6) {
            this.broadcastNonBallEvent(id, {
              type: 'leaderboard.updated',
              matchId: id,
              cycleNumber: envelope.ball.cycleNumber,
              innings: envelope.ball.innings,
              over: envelope.ball.over,
              status: 'COMPLETED',
              settledThroughSeq: envelope.seq,
            });
          }
        },
        onDuplicateIgnored: () => {
          this.duplicatesIgnored += 1;
        },
        onGapRecovered: (count) => {
          this.sequenceGapsRecovered += count;
        },
        onReconcileRun: (recoveredCount) => {
          this.reconciliationRuns += 1;
          this.reconciliationRecoveries += recoveredCount;
        },
        onReconcileError: () => {
          this.reconciliationErrors += 1;
        },
      },
    );
    this.coordinators.set(matchId, coordinator);
    return coordinator;
  }

  async notifyCommittedDelivery(matchId: string, seq: bigint): Promise<void> {
    if (this.closing) return;
    const coordinator = await this.ensureCoordinator(matchId);
    if (!coordinator) return;
    await coordinator.notifyCommitted(seq);
  }

  /**
   * Triggers reconciliation manually (also useful in tests verifying missed-notification recovery).
   */
  async reconcileMatch(matchId: string): Promise<void> {
    const coordinator = await this.ensureCoordinator(matchId);
    if (!coordinator) return;
    await coordinator.reconcile();
  }

  /**
   * Registers a newly upgraded native WebSocket client into its match room.
   * - If `since === null` (live-only mode): joins LIVE immediately at coordinator cursor.
   * - If `since !== null` (replay mode): registers in REPLAYING state BEFORE watermark
   *   capture so no live delivery committed during replay can ever be skipped or reordered.
   */
  registerConnection(
    ws: WebSocket,
    matchId: string,
    since: bigint | null,
    initialLastSeq: bigint,
  ): WsClientRecord {
    const client: WsClientRecord = {
      id: randomUUID(),
      matchId,
      ws,
      state: since === null ? 'LIVE' : 'REPLAYING',
      lastSentSeq: since === null ? initialLastSeq : since,
      replayCursor: since === null ? initialLastSeq : since,
      liveBuffer: [],
      isAlive: true,
      cancelled: false,
      drainingBackpressure: false,
      bufferOverflowed: false,
    };

    let room = this.rooms.get(matchId);
    if (!room) {
      room = new Set();
      this.rooms.set(matchId, room);
    }
    room.add(client);
    this.totalConnections += 1;
    this.acceptedUpgrades += 1;

    // Protocol-level pong refreshes heartbeat liveness (native browsers respond automatically).
    ws.on('pong', () => {
      client.isAlive = true;
    });

    ws.on('message', () => {
      // Public match feed is read-only; no client message may mutate cricket state.
      this.closeClient(client, 1003, 'Inbound messages are not accepted on /ws');
    });

    ws.on('error', () => {
      this.cleanupClient(client);
    });

    ws.on('close', () => {
      this.cleanupClient(client);
    });

    if (since === null) {
      // Synchronously anchor live-only cursor to current broadcast cursor when coordinator exists.
      const coordinator = this.coordinators.get(matchId);
      const anchorSeq = coordinator ? coordinator.getLastBroadcastSeq() : initialLastSeq;
      client.lastSentSeq = anchorSeq;
      client.replayCursor = anchorSeq;

      void this.sendFrame(
        client,
        serializeConnectedMessage({
          type: 'connected',
          matchId,
          latestSeq: Number(anchorSeq),
          replayFrom: null,
        }),
        false,
      );
    } else {
      const task = runClientReplay(
        client,
        since,
        this.dataAccess,
        this.config,
        this.replaySemaphore,
        {
          sendFrame: (c, payload, isSlowSensitive) => this.sendFrame(c, payload, isSlowSensitive),
          onReplayed: (count, durationMs) => {
            this.replayedDeliveries += count;
            this.lastReplayDurationMs = Number(durationMs.toFixed(2));
          },
          onGapRecovered: (count) => {
            this.sequenceGapsRecovered += count;
          },
          onDuplicateIgnored: () => {
            this.duplicatesIgnored += 1;
          },
          closeClient: (c, code, reason) => this.closeClient(c, code, reason),
        },
      ).finally(() => {
        this.activeReplayTasks.delete(task);
      });
      this.activeReplayTasks.add(task);
    }

    return client;
  }

  /**
   * Fans out a pre-serialized canonical ball envelope in O(C) time across subscribed clients.
   * Slow consumers exceeding `maxBufferedBytes` are closed cleanly instead of stalling others.
   */
  private broadcastEnvelope(matchId: string, envelope: PublishedBallEnvelope): void {
    const room = this.rooms.get(matchId);
    if (!room || room.size === 0) return;

    const seqBig = BigInt(envelope.seq);

    // Snapshot iteration guards against concurrent removal during send errors.
    for (const client of [...room]) {
      if (client.cancelled || client.state === 'CLOSED' || client.state === 'CLOSING') {
        continue;
      }

      if (client.state === 'REPLAYING') {
        if (client.liveBuffer.length >= this.config.maxReplayBufferEvents) {
          // Bounded memory: drop buffer and flag DB gap recovery instead of unbounded growth.
          client.bufferOverflowed = true;
          client.liveBuffer = [];
          continue;
        }
        client.liveBuffer.push(envelope);
        continue;
      }

      // LIVE state safety checks
      if (seqBig <= client.lastSentSeq) {
        this.duplicatesIgnored += 1;
        continue;
      }
      if (seqBig > client.lastSentSeq + 1n) {
        // Never emit a higher sequence ahead of an unresolved gap — force clean reconnect.
        this.closeClient(client, 1011, 'Sequence gap detected; please reconnect');
        continue;
      }
      if (client.ws.readyState !== 1 /* OPEN */) {
        this.cleanupClient(client);
        continue;
      }
      if (client.ws.bufferedAmount > this.config.maxBufferedBytes) {
        this.slowClientDisconnects += 1;
        console.warn(
          `[ws] Disconnecting slow client=${client.id} match=${matchId} buffered=${client.ws.bufferedAmount}`,
        );
        this.terminateClient(client);
        continue;
      }

      try {
        client.ws.send(envelope.payload, (err) => {
          if (err) {
            this.cleanupClient(client);
          }
        });
        client.lastSentSeq = seqBig;
        client.replayCursor = seqBig;
      } catch {
        this.cleanupClient(client);
      }
    }
  }

  private async sendFrame(
    client: WsClientRecord,
    payload: string,
    isSlowSensitive: boolean,
  ): Promise<boolean> {
    if (client.cancelled || client.ws.readyState !== 1 /* OPEN */) {
      return false;
    }

    if (isSlowSensitive && client.ws.bufferedAmount > this.config.maxBufferedBytes) {
      // Wait briefly for backpressure drain during replay; terminate persistently slow client.
      const drained = await this.waitForBackpressureDrain(client, 2_000);
      if (!drained || client.cancelled || client.ws.readyState !== 1) {
        if (!client.cancelled) {
          this.slowClientDisconnects += 1;
          this.terminateClient(client);
        }
        return false;
      }
    }

    return new Promise<boolean>((resolve) => {
      try {
        client.ws.send(payload, (err) => {
          if (err) {
            this.cleanupClient(client);
            resolve(false);
            return;
          }
          resolve(true);
        });
      } catch {
        this.cleanupClient(client);
        resolve(false);
      }
    });
  }

  private async waitForBackpressureDrain(
    client: WsClientRecord,
    timeoutMs: number,
  ): Promise<boolean> {
    const start = Date.now();
    while (
      !client.cancelled &&
      client.ws.readyState === 1 &&
      client.ws.bufferedAmount > this.config.maxBufferedBytes / 2
    ) {
      if (Date.now() - start >= timeoutMs) return false;
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 100);
      timer.unref();
      try {
        await once(client.ws, 'close', { signal: ac.signal });
        return false;
      } catch {
        // Expected polling tick to re-check bufferedAmount.
      } finally {
        clearTimeout(timer);
        ac.abort();
      }
    }
    return !client.cancelled && client.ws.readyState === 1;
  }

  private runHeartbeatSweep(): void {
    if (this.closing) return;
    for (const room of this.rooms.values()) {
      for (const client of [...room]) {
        if (client.cancelled || client.ws.readyState !== 1) {
          this.cleanupClient(client);
          continue;
        }
        if (!client.isAlive) {
          this.heartbeatTimeouts += 1;
          this.terminateClient(client);
          continue;
        }
        client.isAlive = false;
        try {
          client.ws.ping();
        } catch {
          this.cleanupClient(client);
        }
      }
    }
  }

  private runReconciliationSweep(): void {
    if (this.closing) return;
    for (const coordinator of this.coordinators.values()) {
      void coordinator.reconcile();
    }
  }

  closeClient(client: WsClientRecord, code: number, reason: string): void {
    if (client.state === 'CLOSED' || client.state === 'CLOSING') return;
    client.state = 'CLOSING';
    client.cancelled = true;
    client.liveBuffer = [];
    try {
      if (client.ws.readyState === 1 || client.ws.readyState === 0) {
        client.ws.close(code, reason.slice(0, 120));
      }
    } catch {
      // Ignore close error on already broken socket.
    }
    this.cleanupClient(client);
  }

  private terminateClient(client: WsClientRecord): void {
    client.state = 'CLOSING';
    client.cancelled = true;
    client.liveBuffer = [];
    try {
      client.ws.terminate();
    } catch {
      // Ignore termination errors.
    }
    this.cleanupClient(client);
  }

  private cleanupClient(client: WsClientRecord): void {
    if (client.state === 'CLOSED') return;
    client.state = 'CLOSED';
    client.cancelled = true;
    client.liveBuffer = [];

    const room = this.rooms.get(client.matchId);
    if (room && room.delete(client)) {
      this.totalConnections = Math.max(0, this.totalConnections - 1);
      if (room.size === 0) {
        this.rooms.delete(client.matchId);
        this.lastChatCursors.delete(client.matchId);
        this.recentChatIds.delete(client.matchId);
        this.lastCommentaryCursors.delete(client.matchId);
        this.recentCommentarySeqs.delete(client.matchId);
        // Prune inactive coordinators for matches without an attached simulator to bound memory.
        if (!this.attachedSimulatorMatches.has(client.matchId)) {
          const coord = this.coordinators.get(client.matchId);
          coord?.close();
          this.coordinators.delete(client.matchId);
        }
      }
    }
  }

  /**
   * Gracefully shuts down the WebSocket hub:
   * stops timers, unsubscribes simulator hooks, cancels replays, closes all sockets with
   * 1001 Going Away, and terminates stragglers within `shutdownCloseTimeoutMs`.
   */
  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;

    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    if (this.chatReconcileTimer) {
      clearInterval(this.chatReconcileTimer);
      this.chatReconcileTimer = null;
    }
    this.lastChatCursors.clear();
    this.recentChatIds.clear();
    this.chatReconcileInFlight.clear();
    this.lastCommentaryCursors.clear();
    this.recentCommentarySeqs.clear();
    this.commentaryReconcileInFlight.clear();

    for (const unsub of this.simulatorUnsubs) {
      unsub();
    }
    this.simulatorUnsubs.length = 0;

    await this.transport.close();

    for (const coordinator of this.coordinators.values()) {
      coordinator.close();
    }
    this.coordinators.clear();
    this.attachedSimulatorMatches.clear();

    const allClients: WsClientRecord[] = [];
    for (const room of this.rooms.values()) {
      for (const client of room) {
        allClients.push(client);
        client.cancelled = true;
        client.liveBuffer = [];
        try {
          if (client.ws.readyState === 1 || client.ws.readyState === 0) {
            client.ws.close(1001, 'Server shutting down');
          }
        } catch {
          // ignore
        }
      }
    }

    if (allClients.length > 0 || this.activeReplayTasks.size > 0) {
      const deadline = new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.config.shutdownCloseTimeoutMs);
        timer.unref();
      });
      await Promise.race([
        Promise.allSettled([...this.activeReplayTasks]),
        deadline,
      ]);
    }

    for (const client of allClients) {
      try {
        if (client.ws.readyState !== 3 /* CLOSED */) {
          client.ws.terminate();
        }
      } catch {
        // ignore
      }
      this.cleanupClient(client);
    }

    this.rooms.clear();
    this.totalConnections = 0;
  }
}
