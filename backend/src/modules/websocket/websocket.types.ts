import type { WebSocket } from 'ws';
import type { ChatHistoryCursor, ChatMessageRecord } from '../chat/chat.types.js';
import type { CommentaryRecord } from '../commentary/commentary.types.js';
import type { InningsSummaryDto } from '../innings-summary/innings-summary.types.js';
import type { BallDto } from '../matches/matches.types.js';

export type WsConnectionState = 'REPLAYING' | 'LIVE' | 'CLOSING' | 'CLOSED';

export interface WsConfig {
  heartbeatIntervalMs: number;
  reconcileIntervalMs: number;
  maxConnections: number;
  maxConcurrentUpgrades: number;
  maxPayloadBytes: number;
  maxBufferedBytes: number;
  replayBatchSize: number;
  maxReplayBufferEvents: number;
  maxConcurrentReplays: number;
  allowedOrigins: readonly string[];
  shutdownCloseTimeoutMs: number;
  maxUrlLength: number;
  upgradeTimeoutMs?: number;
}

export interface ConnectedMessage {
  type: 'connected';
  matchId: string;
  latestSeq: number;
  replayFrom: number | null;
}

export interface WsErrorMessage {
  type: 'error';
  code: string;
  message: string;
}

export interface PublishedBallEnvelope {
  seq: number;
  payload: string;
  ball: BallDto;
}

export interface WsClientRecord {
  readonly id: string;
  readonly matchId: string;
  readonly ws: WebSocket;
  state: WsConnectionState;
  lastSentSeq: bigint;
  replayCursor: bigint;
  /** Bounded buffer holding live events arriving while this client replays history. */
  liveBuffer: PublishedBallEnvelope[];
  isAlive: boolean;
  cancelled: boolean;
  drainingBackpressure: boolean;
  /** Set true if liveBuffer exceeded maxReplayBufferEvents; forces DB gap catch-up. */
  bufferOverflowed: boolean;
}

export interface WsMetrics {
  activeConnections: number;
  acceptedUpgrades: number;
  rejectedUpgrades: number;
  liveDeliveriesPublished: number;
  replayedDeliveries: number;
  duplicatesIgnored: number;
  sequenceGapsRecovered: number;
  reconciliationRuns: number;
  reconciliationRecoveries: number;
  reconciliationErrors: number;
  slowClientDisconnects: number;
  heartbeatTimeouts: number;
  lastReplayDurationMs: number | null;
  lastBroadcastDurationMs: number | null;
}

export interface WsDataAccess {
  /** Returns committed matches.last_seq, or null if the match does not exist. */
  getMatchLastSeq(matchId: string): Promise<bigint | null>;
  /** Returns committed BallDto rows with `gtSeq < seq <= lteSeq` ascending, capped at `limit`. */
  fetchBalls(matchId: string, gtSeq: bigint, lteSeq: bigint, limit: number): Promise<BallDto[]>;
  /** Optional chat cursor & recovery hooks (independent of cricket delivery sequence). */
  getLatestChatCursor?(matchId: string): Promise<ChatHistoryCursor | null>;
  fetchChatMessagesAfter?(
    matchId: string,
    after: ChatHistoryCursor | null,
    limit: number,
  ): Promise<ChatMessageRecord[]>;
  /** Optional commentary recovery hooks (independent of cricket delivery sequence). */
  getLatestCommentaryCursorTs?(matchId: string): Promise<string | null>;
  fetchCommentaryUpdatedSince?(
    matchId: string,
    sinceCursorTs: string | null,
    limit: number,
  ): Promise<CommentaryRecord[]>;
  /** Optional innings summary recovery hooks (independent of cricket delivery sequence). */
  getLatestInningsSummaryCursorTs?(matchId: string): Promise<string | null>;
  fetchInningsSummariesUpdatedSince?(
    matchId: string,
    sinceCursorTs: string | null,
    limit: number,
  ): Promise<Array<{ dto: InningsSummaryDto; cursorTs: string }>>;
}
