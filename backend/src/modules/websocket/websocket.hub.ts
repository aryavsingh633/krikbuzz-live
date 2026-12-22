import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { WebSocket } from 'ws';
import type { PrismaClient } from '../../generated/prisma/client.js';
import { fetchBallBatch } from '../matches/matches.service.js';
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

  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reconcileTimer: NodeJS.Timeout | null = null;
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

  constructor(
    private readonly dataAccess: WsDataAccess,
    private readonly config: WsConfig,
  ) {
    this.replaySemaphore = new ReplaySemaphore(config.maxConcurrentReplays);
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
  }

  /**
   * Attaches the hub to a SimulatorService's post-commit hook for immediate low-latency
   * publication. Unsubscribed cleanly during shutdown.
   */
  async attachSimulator(matchId: string, simulatorService: SimulatorService): Promise<void> {
    this.attachedSimulatorMatches.add(matchId);
    await this.ensureCoordinator(matchId);
    const unsub = simulatorService.onDeliveryCommitted((event) => {
      void this.notifyCommittedDelivery(matchId, BigInt(event.seq)).then(() => {
        // Post-commit invalidation for VOIDED/terminal overs (completed 6th-ball overs are
        // already emitted by onBroadcast so both immediate and reconciled paths stay in sync).
        if (event.settledOver && event.settledOver.status === 'VOIDED') {
          this.broadcastNonBallEvent(matchId, {
            type: 'leaderboard.updated',
            matchId,
            cycleNumber: event.cycleNumber,
            innings: event.settledOver.inningsNumber,
            over: event.settledOver.overNumber,
            status: event.settledOver.status,
            settledThroughSeq: event.seq,
          });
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

    for (const unsub of this.simulatorUnsubs) {
      unsub();
    }
    this.simulatorUnsubs.length = 0;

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
