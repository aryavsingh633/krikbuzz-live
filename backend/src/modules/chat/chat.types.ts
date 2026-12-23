export type ModerationCategory =
  | 'SAFE'
  | 'HARASSMENT'
  | 'HATE_SPEECH'
  | 'THREAT'
  | 'TARGETED_ABUSE'
  | 'SEVERE_PROFANITY'
  | 'INAPPROPRIATE';

export interface ChatModerationDecision {
  allowed: boolean;
  category: ModerationCategory;
}

/** Public-safe DTO returned by chat HTTP endpoints. Never includes email, passwordHash, or prompts. */
export interface ChatMessageDto {
  id: string;
  matchId: string;
  authorName: string;
  text: string;
  createdAt: string;
}

/** Internal record carrying a microsecond-exact opaque cursor for lossless pagination. */
export interface ChatMessageRecord extends ChatMessageDto {
  cursor: string;
}

/** WebSocket broadcast event for moderation-approved fan chat (does not consume ball seq). */
export interface ChatBroadcastEvent {
  type: 'chat';
  matchId: string;
  message: {
    id: string;
    authorName: string;
    text: string;
    createdAt: string;
  };
}

export interface ChatHistoryCursor {
  /** Microsecond-precision UTC ISO timestamp from PostgreSQL (YYYY-MM-DDTHH:mm:ss.SSSSSSZ). */
  timestamp: string;
  id: string;
}

export interface ChatHistoryQuery {
  limit: number;
  before: ChatHistoryCursor | null;
  after: ChatHistoryCursor | null;
}

export interface ChatHistoryResponse {
  matchId: string;
  messages: ChatMessageDto[];
  hasMore: boolean;
  nextBeforeCursor: string | null;
  nextAfterCursor: string | null;
  latestCursor: string | null;
}
