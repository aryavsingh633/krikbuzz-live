import type { PrismaClient } from '../../generated/prisma/client.js';
import { AppError } from '../../utils/errors.js';
import type { ChatModerator } from './chat.moderation.js';
import type {
  ChatBroadcastEvent,
  ChatHistoryCursor,
  ChatHistoryQuery,
  ChatHistoryResponse,
  ChatMessageDto,
  ChatMessageRecord,
} from './chat.types.js';
import { encodeChatCursor } from './chat.validation.js';

interface ChatRow {
  id: string;
  match_id: string;
  text: string;
  created_at: Date;
  cursor_ts: string;
  author_name: string;
}

export interface ChatUserIdentity {
  id: string;
  name: string;
}

export interface ChatService {
  postMessage(
    matchId: string,
    user: ChatUserIdentity,
    text: string,
  ): Promise<ChatMessageDto>;
  getMessages(matchId: string, query: ChatHistoryQuery): Promise<ChatHistoryResponse>;
}

export interface CreateChatServiceOptions {
  prisma: PrismaClient;
  moderator: ChatModerator;
  /** Non-blocking post-commit hook broadcasting approved messages over WebSocket. */
  onMessageCommitted?: (event: ChatBroadcastEvent) => void;
}

function mapChatRow(row: ChatRow): ChatMessageRecord {
  // Preserve PostgreSQL microsecond-exact UTC ISO timestamp so ordering & cursors stay lossless.
  const createdAt =
    row.cursor_ts ||
    (row.created_at instanceof Date
      ? row.created_at.toISOString()
      : new Date(row.created_at).toISOString());
  return {
    id: row.id,
    matchId: row.match_id,
    authorName: row.author_name,
    text: row.text,
    createdAt,
    cursor: encodeChatCursor({ timestamp: row.cursor_ts, id: row.id }),
  };
}

function toPublicDto(record: ChatMessageRecord): ChatMessageDto {
  return {
    id: record.id,
    matchId: record.matchId,
    authorName: record.authorName,
    text: record.text,
    createdAt: record.createdAt,
  };
}

/**
 * Fetches approved chat messages strictly after `afterCursor` in chronological order.
 * Reused by WebSocketHub's independent chat reconciliation sweep to recover missed broadcasts.
 */
export async function fetchApprovedChatMessagesAfter(
  prisma: PrismaClient,
  matchId: string,
  afterCursor: ChatHistoryCursor | null,
  limit: number,
): Promise<ChatMessageRecord[]> {
  const rows = afterCursor
    ? await prisma.$queryRaw<ChatRow[]>`
        SELECT
          cm.id,
          cm.match_id,
          cm.text,
          cm.created_at,
          to_char(cm.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts,
          u.name AS author_name
        FROM chat_messages cm
        INNER JOIN users u ON u.id = cm.user_id
        WHERE cm.match_id = ${matchId}
          AND cm.moderation_status = 'APPROVED'
          AND (cm.created_at, cm.id) > (${afterCursor.timestamp}::timestamptz, ${afterCursor.id}::uuid)
        ORDER BY cm.created_at ASC, cm.id ASC
        LIMIT ${limit}
      `
    : await prisma.$queryRaw<ChatRow[]>`
        SELECT
          cm.id,
          cm.match_id,
          cm.text,
          cm.created_at,
          to_char(cm.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts,
          u.name AS author_name
        FROM chat_messages cm
        INNER JOIN users u ON u.id = cm.user_id
        WHERE cm.match_id = ${matchId}
          AND cm.moderation_status = 'APPROVED'
        ORDER BY cm.created_at ASC, cm.id ASC
        LIMIT ${limit}
      `;
  return rows.map(mapChatRow);
}

/**
 * Returns the latest committed approved chat cursor for a match (or null if chat is empty).
 */
export async function getLatestApprovedChatCursor(
  prisma: PrismaClient,
  matchId: string,
): Promise<ChatHistoryCursor | null> {
  const rows = await prisma.$queryRaw<Array<{ id: string; cursor_ts: string }>>`
    SELECT
      cm.id,
      to_char(cm.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts
    FROM chat_messages cm
    WHERE cm.match_id = ${matchId}
      AND cm.moderation_status = 'APPROVED'
    ORDER BY cm.created_at DESC, cm.id DESC
    LIMIT 1
  `;
  const row = rows[0];
  return row ? { timestamp: row.cursor_ts, id: row.id } : null;
}

/**
 * Persistent fan chat service enforcing:
 * 1. Match existence check (404) before spending AI credits.
 * 2. AI moderation completely outside any database transaction or lock.
 * 3. Rejection (422) and provider failure (503) never persist or broadcast.
 * 4. Post-commit WebSocket broadcast isolated so publication failures never lose committed data.
 *
 * Chat history is match-wide across looping match cycles on the permanent "demo" match.
 */
export function createChatService(options: CreateChatServiceOptions): ChatService {
  const { prisma, moderator, onMessageCommitted } = options;

  async function ensureMatchExists(matchId: string): Promise<void> {
    const match = await prisma.match.findUnique({
      where: { id: matchId },
      select: { id: true },
    });
    if (!match) {
      throw new AppError(404, `Match "${matchId}" was not found`, 'MATCH_NOT_FOUND');
    }
  }

  return {
    async postMessage(matchId, user, text) {
      // Avoid spending OpenRouter tokens on unknown matches.
      await ensureMatchExists(matchId);

      // Run external moderation with ZERO DB transactions, simulator locks, or WS locks held.
      const decision = await moderator.moderate(text);
      if (!decision.allowed) {
        // Never persist, broadcast, or log raw abusive message text.
        throw new AppError(
          422,
          'Your message violates community guidelines and was not posted.',
          'CHAT_MODERATION_REJECTED',
        );
      }

      // Persist approved message atomically and read back PostgreSQL's microsecond-exact timestamp.
      const inserted = await prisma.$queryRaw<
        Array<{ id: string; match_id: string; text: string; cursor_ts: string }>
      >`
        INSERT INTO chat_messages (match_id, user_id, text, moderation_status)
        VALUES (${matchId}, ${user.id}::uuid, ${text}, 'APPROVED')
        RETURNING
          id,
          match_id,
          text,
          to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts
      `;
      const row = inserted[0]!;

      const dto: ChatMessageDto = {
        id: row.id,
        matchId: row.match_id,
        authorName: user.name,
        text: row.text,
        createdAt: row.cursor_ts,
      };

      if (onMessageCommitted) {
        try {
          onMessageCommitted({
            type: 'chat',
            matchId: dto.matchId,
            message: {
              id: dto.id,
              authorName: dto.authorName,
              text: dto.text,
              createdAt: dto.createdAt,
            },
          });
        } catch {
          // Publication failure must never turn a committed message into an HTTP error;
          // WebSocket chat reconciliation & client reconnect catch-up recover it safely.
          console.warn('[chat] Post-commit broadcast hook failed');
        }
      }

      return dto;
    },

    async getMessages(matchId, query) {
      await ensureMatchExists(matchId);
      const fetchLimit = query.limit + 1;

      if (query.after) {
        const rows = await fetchApprovedChatMessagesAfter(
          prisma,
          matchId,
          query.after,
          fetchLimit,
        );
        const hasMore = rows.length > query.limit;
        const page = hasMore ? rows.slice(0, query.limit) : rows;
        const last = page[page.length - 1] ?? null;
        return {
          matchId,
          messages: page.map(toPublicDto),
          hasMore,
          nextBeforeCursor: null,
          nextAfterCursor: hasMore && last ? last.cursor : null,
          latestCursor: last ? last.cursor : encodeChatCursor(query.after),
        };
      }

      // Default (most recent page) or loading older messages before `query.before`.
      const rowsDesc = query.before
        ? await prisma.$queryRaw<ChatRow[]>`
            SELECT
              cm.id,
              cm.match_id,
              cm.text,
              cm.created_at,
              to_char(cm.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts,
              u.name AS author_name
            FROM chat_messages cm
            INNER JOIN users u ON u.id = cm.user_id
            WHERE cm.match_id = ${matchId}
              AND cm.moderation_status = 'APPROVED'
              AND (cm.created_at, cm.id) < (${query.before.timestamp}::timestamptz, ${query.before.id}::uuid)
            ORDER BY cm.created_at DESC, cm.id DESC
            LIMIT ${fetchLimit}
          `
        : await prisma.$queryRaw<ChatRow[]>`
            SELECT
              cm.id,
              cm.match_id,
              cm.text,
              cm.created_at,
              to_char(cm.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts,
              u.name AS author_name
            FROM chat_messages cm
            INNER JOIN users u ON u.id = cm.user_id
            WHERE cm.match_id = ${matchId}
              AND cm.moderation_status = 'APPROVED'
            ORDER BY cm.created_at DESC, cm.id DESC
            LIMIT ${fetchLimit}
          `;

      const hasMore = rowsDesc.length > query.limit;
      const trimmedDesc = hasMore ? rowsDesc.slice(0, query.limit) : rowsDesc;
      // Return chronological order (oldest -> newest) for intuitive chat display.
      const chronological = trimmedDesc.map(mapChatRow).reverse();
      const first = chronological[0] ?? null;
      const last = chronological[chronological.length - 1] ?? null;

      return {
        matchId,
        messages: chronological.map(toPublicDto),
        hasMore,
        nextBeforeCursor: hasMore && first ? first.cursor : null,
        nextAfterCursor: null,
        latestCursor: last ? last.cursor : null,
      };
    },
  };
}
