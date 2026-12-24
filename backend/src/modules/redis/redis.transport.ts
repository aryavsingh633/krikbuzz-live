import { randomUUID } from 'node:crypto';
import { isPlainObject } from '../../utils/validators.js';
import type { InningsSummaryDto } from '../innings-summary/innings-summary.types.js';
import type { RedisManager } from './redis.client.js';
import { buildEventsChannel } from './redis.config.js';

export type RealtimeEventEnvelope =
  | {
      version: 1;
      type: 'ball';
      originId: string;
      matchId: string;
      /** Sequence hint ONLY — receivers always fetch canonical BallDto from PostgreSQL. */
      seq: number;
      publishedAtMs: number;
    }
  | {
      version: 1;
      type: 'leaderboard.updated';
      originId: string;
      matchId: string;
      cycleNumber: number;
      innings: number;
      over: number;
      status: 'COMPLETED' | 'VOIDED';
      settledThroughSeq: number;
    }
  | {
      version: 1;
      type: 'chat';
      originId: string;
      matchId: string;
      /** Public safe DTO only — never email, passwordHash, JWT, or moderation metadata. */
      message: {
        id: string;
        authorName: string;
        text: string;
        createdAt: string;
      };
    }
  | {
      version: 1;
      type: 'commentary';
      originId: string;
      matchId: string;
      ballSeq: number;
      text: string;
      model?: string;
      createdAt?: string;
    }
  | {
      version: 1;
      type: 'innings.summary';
      originId: string;
      matchId: string;
      cycleNumber: number;
      inningsNumber: 1 | 2;
      terminalSeq: number;
      summary: InningsSummaryDto;
    };

export type DistributiveEventPayload =
  | Omit<Extract<RealtimeEventEnvelope, { type: 'ball' }>, 'version' | 'originId'>
  | Omit<Extract<RealtimeEventEnvelope, { type: 'leaderboard.updated' }>, 'version' | 'originId'>
  | Omit<Extract<RealtimeEventEnvelope, { type: 'chat' }>, 'version' | 'originId'>
  | Omit<Extract<RealtimeEventEnvelope, { type: 'commentary' }>, 'version' | 'originId'>
  | Omit<Extract<RealtimeEventEnvelope, { type: 'innings.summary' }>, 'version' | 'originId'>;

export interface TransportMetrics {
  mode: 'local' | 'redis';
  channel: string | null;
  healthy: boolean;
  published: number;
  received: number;
  ignoredSelf: number;
  ignoredInvalid: number;
  publishErrors: number;
}

export interface RealtimeEventTransport {
  readonly instanceId: string;
  start(onRemoteEvent: (event: RealtimeEventEnvelope) => void): Promise<void>;
  publish(event: DistributiveEventPayload): Promise<boolean>;
  getMetrics(): TransportMetrics;
  close(): Promise<void>;
}

const VALID_MATCH_ID = (v: unknown): v is string =>
  typeof v === 'string' && v.trim().length > 0 && v.length <= 64;

const SAFE_POS_INT = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/**
 * Strictly validates inbound Redis Pub/Sub envelopes at runtime so malformed or injected
 * messages on the channel can never crash a backend instance or leak unexpected fields.
 */
export function parseRealtimeEnvelope(raw: string): RealtimeEventEnvelope | null {
  if (raw.length === 0 || raw.length > 16_384) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  if (parsed.version !== 1) return null;
  if (typeof parsed.originId !== 'string' || parsed.originId.length === 0 || parsed.originId.length > 128) {
    return null;
  }
  if (!VALID_MATCH_ID(parsed.matchId)) return null;

  switch (parsed.type) {
    case 'ball': {
      if (!SAFE_POS_INT(parsed.seq) || parsed.seq < 1) return null;
      if (typeof parsed.publishedAtMs !== 'number' || !Number.isFinite(parsed.publishedAtMs)) {
        return null;
      }
      return {
        version: 1,
        type: 'ball',
        originId: parsed.originId,
        matchId: parsed.matchId,
        seq: parsed.seq,
        publishedAtMs: parsed.publishedAtMs,
      };
    }
    case 'leaderboard.updated': {
      if (
        !SAFE_POS_INT(parsed.cycleNumber) ||
        !SAFE_POS_INT(parsed.innings) ||
        !SAFE_POS_INT(parsed.over) ||
        !SAFE_POS_INT(parsed.settledThroughSeq)
      ) {
        return null;
      }
      if (parsed.status !== 'COMPLETED' && parsed.status !== 'VOIDED') return null;
      return {
        version: 1,
        type: 'leaderboard.updated',
        originId: parsed.originId,
        matchId: parsed.matchId,
        cycleNumber: parsed.cycleNumber,
        innings: parsed.innings,
        over: parsed.over,
        status: parsed.status,
        settledThroughSeq: parsed.settledThroughSeq,
      };
    }
    case 'chat': {
      if (!isPlainObject(parsed.message)) return null;
      const msg = parsed.message;
      if (
        typeof msg.id !== 'string' ||
        msg.id.length === 0 ||
        msg.id.length > 64 ||
        typeof msg.authorName !== 'string' ||
        msg.authorName.length > 120 ||
        typeof msg.text !== 'string' ||
        msg.text.length === 0 ||
        msg.text.length > 2_000 ||
        typeof msg.createdAt !== 'string' ||
        msg.createdAt.length === 0 ||
        msg.createdAt.length > 64
      ) {
        return null;
      }
      return {
        version: 1,
        type: 'chat',
        originId: parsed.originId,
        matchId: parsed.matchId,
        message: {
          id: msg.id,
          authorName: msg.authorName,
          text: msg.text,
          createdAt: msg.createdAt,
        },
      };
    }
    case 'commentary': {
      if (
        !SAFE_POS_INT(parsed.ballSeq) ||
        parsed.ballSeq < 1 ||
        typeof parsed.text !== 'string' ||
        parsed.text.length === 0 ||
        parsed.text.length > 500
      ) {
        return null;
      }
      return {
        version: 1,
        type: 'commentary',
        originId: parsed.originId,
        matchId: parsed.matchId,
        ballSeq: parsed.ballSeq,
        text: parsed.text,
        ...(typeof parsed.model === 'string' && parsed.model.length <= 120
          ? { model: parsed.model }
          : {}),
        ...(typeof parsed.createdAt === 'string' && parsed.createdAt.length <= 64
          ? { createdAt: parsed.createdAt }
          : {}),
      };
    }
    case 'innings.summary': {
      if (
        !SAFE_POS_INT(parsed.cycleNumber) ||
        parsed.cycleNumber < 1 ||
        (parsed.inningsNumber !== 1 && parsed.inningsNumber !== 2) ||
        !SAFE_POS_INT(parsed.terminalSeq) ||
        parsed.terminalSeq < 1 ||
        !isPlainObject(parsed.summary)
      ) {
        return null;
      }
      const s = parsed.summary;
      if (
        typeof s.id !== 'string' ||
        s.id.length === 0 ||
        typeof s.matchId !== 'string' ||
        s.matchId !== parsed.matchId ||
        typeof s.inningsId !== 'string' ||
        s.inningsId.length === 0 ||
        typeof s.matchCycleId !== 'string' ||
        s.matchCycleId.length === 0 ||
        (s.inningsNumber !== 1 && s.inningsNumber !== 2) ||
        !SAFE_POS_INT(s.cycleNumber) ||
        !SAFE_POS_INT(s.terminalSeq) ||
        !Array.isArray(s.highlights) ||
        s.highlights.length !== 3 ||
        !isPlainObject(s.snapshot) ||
        typeof s.provider !== 'string' ||
        typeof s.model !== 'string' ||
        typeof s.generatedAt !== 'string'
      ) {
        return null;
      }
      for (const h of s.highlights) {
        if (
          !isPlainObject(h) ||
          typeof h.factId !== 'string' ||
          typeof h.category !== 'string' ||
          typeof h.title !== 'string' ||
          typeof h.description !== 'string' ||
          typeof h.factLine !== 'string'
        ) {
          return null;
        }
      }
      return {
        version: 1,
        type: 'innings.summary',
        originId: parsed.originId,
        matchId: parsed.matchId,
        cycleNumber: parsed.cycleNumber,
        inningsNumber: parsed.inningsNumber,
        terminalSeq: parsed.terminalSeq,
        summary: s as unknown as InningsSummaryDto,
      };
    }
    default:
      return null;
  }
}

/** No-op in-process transport used in single-instance local dev and offline unit tests. */
export class InProcessEventTransport implements RealtimeEventTransport {
  readonly instanceId: string;
  private published = 0;

  constructor(instanceId = randomUUID()) {
    this.instanceId = instanceId;
  }

  async start(): Promise<void> {
    // Local single-instance mode requires no external subscription.
  }

  async publish(): Promise<boolean> {
    this.published += 1;
    return true;
  }

  getMetrics(): TransportMetrics {
    return {
      mode: 'local',
      channel: null,
      healthy: true,
      published: this.published,
      received: 0,
      ignoredSelf: 0,
      ignoredInvalid: 0,
      publishErrors: 0,
    };
  }

  async close(): Promise<void> {
    // Nothing to close.
  }
}

/**
 * Redis Pub/Sub cross-instance event transport.
 *
 * Self-echo deduplication:
 * Every envelope includes the sender's unique `originId`. The publishing instance delivers
 * immediately to its local WebSocket clients and ignores its own echoed Redis notification.
 * Remote instances validate the envelope and feed it straight into their ordered
 * `WebSocketHub` handlers (`notifyCommittedDelivery`, `broadcastChatMessage`, etc.).
 */
export class RedisEventTransport implements RealtimeEventTransport {
  readonly instanceId: string;
  private readonly channel: string;
  private started = false;
  private published = 0;
  private received = 0;
  private ignoredSelf = 0;
  private ignoredInvalid = 0;
  private publishErrors = 0;

  constructor(
    private readonly redis: RedisManager,
    instanceId = randomUUID(),
  ) {
    this.instanceId = instanceId;
    this.channel = buildEventsChannel(redis.config.keyPrefix);
  }

  get channelName(): string {
    return this.channel;
  }

  async start(onRemoteEvent: (event: RealtimeEventEnvelope) => void): Promise<void> {
    if (this.started) return;
    this.started = true;
    await this.redis.subscribe(this.channel, (raw) => {
      const envelope = parseRealtimeEnvelope(raw);
      if (!envelope) {
        this.ignoredInvalid += 1;
        return;
      }
      if (envelope.originId === this.instanceId) {
        this.ignoredSelf += 1;
        return;
      }
      this.received += 1;
      onRemoteEvent(envelope);
    });
  }

  async publish(event: DistributiveEventPayload): Promise<boolean> {
    const envelope: RealtimeEventEnvelope = {
      version: 1,
      originId: this.instanceId,
      ...event,
    } as RealtimeEventEnvelope;
    try {
      await this.redis.publish(this.channel, JSON.stringify(envelope));
      this.published += 1;
      return true;
    } catch (err) {
      this.publishErrors += 1;
      // Do NOT throw back to callers: PostgreSQL remains authoritative and each instance's
      // periodic reconciliation sweep recovers missed notifications automatically.
      console.warn(
        `[redis-transport] Failed publishing type=${event.type} match=${event.matchId}:`,
        err instanceof Error ? err.message : 'Unknown error',
      );
      return false;
    }
  }

  getMetrics(): TransportMetrics {
    return {
      mode: 'redis',
      channel: this.channel,
      healthy: this.redis.isHealthy(),
      published: this.published,
      received: this.received,
      ignoredSelf: this.ignoredSelf,
      ignoredInvalid: this.ignoredInvalid,
      publishErrors: this.publishErrors,
    };
  }

  async close(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    try {
      await this.redis.unsubscribe(this.channel);
    } catch {
      // ignore during shutdown
    }
  }
}
