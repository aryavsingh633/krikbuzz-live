import { AppError } from '../../utils/errors.js';
import { assertAllowedKeys, isPlainObject, isUuid } from '../../utils/validators.js';
import type { ChatHistoryCursor, ChatHistoryQuery } from './chat.types.js';

export const MAX_CHAT_MESSAGE_CODE_POINTS = 500;
export const DEFAULT_CHAT_HISTORY_LIMIT = 50;
export const MAX_CHAT_HISTORY_LIMIT = 100;

const ALLOWED_CHAT_BODY_KEYS = new Set(['text']);
const MATCH_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
// Reject ASCII control chars (null byte, CR, LF, tab, etc.) and Unicode line separators
// while preserving Hindi Devanagari, Hinglish, English, punctuation, and emojis.
const CHAT_CONTROL_CHAR_REGEX = /[\u0000-\u001F\u007F\u2028\u2029]/; // eslint-disable-line no-control-regex
// Microsecond-precision UTC ISO timestamp produced by PostgreSQL to_char(..., 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"').
const CURSOR_TS_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

export function countCodePoints(text: string): number {
  return Array.from(text).length;
}

export function validateChatMatchId(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new AppError(400, 'Invalid match ID', 'VALIDATION_ERROR');
  }
  const trimmed = raw.trim();
  if (!MATCH_ID_REGEX.test(trimmed)) {
    throw new AppError(400, 'Invalid match ID', 'VALIDATION_ERROR');
  }
  return trimmed;
}

/**
 * Strictly validates POST /api/matches/:id/chat request bodies.
 * Rejects privileged/unexpected fields (e.g. userId, role, authorName, moderationStatus).
 */
export function validateChatMessageBody(body: unknown): string {
  if (!isPlainObject(body)) {
    throw new AppError(400, 'Request body must be a JSON object', 'VALIDATION_ERROR');
  }
  assertAllowedKeys(body, ALLOWED_CHAT_BODY_KEYS);

  const rawText = body.text;
  if (typeof rawText !== 'string') {
    throw new AppError(400, 'Message "text" must be a string', 'VALIDATION_ERROR');
  }
  if (CHAT_CONTROL_CHAR_REGEX.test(rawText)) {
    throw new AppError(
      400,
      'Message contains unsupported control characters',
      'VALIDATION_ERROR',
    );
  }

  const trimmed = rawText.trim();
  const codePoints = countCodePoints(trimmed);
  if (codePoints === 0) {
    throw new AppError(400, 'Message cannot be empty or whitespace only', 'VALIDATION_ERROR');
  }
  if (codePoints > MAX_CHAT_MESSAGE_CODE_POINTS) {
    throw new AppError(
      400,
      `Message must not exceed ${MAX_CHAT_MESSAGE_CODE_POINTS} characters`,
      'VALIDATION_ERROR',
    );
  }

  return trimmed;
}

/** Encodes a microsecond-exact (created_at, id) keyset cursor into an opaque URL-safe string. */
export function encodeChatCursor(cursor: ChatHistoryCursor): string {
  return Buffer.from(JSON.stringify({ t: cursor.timestamp, i: cursor.id }), 'utf8').toString(
    'base64url',
  );
}

/**
 * Subtracts `lookbackMs` from a PostgreSQL microsecond UTC timestamp while preserving exact
 * sub-millisecond digits so overlapping recovery queries catch late-committing MVCC rows.
 */
export function subtractMsFromCursorTimestamp(cursorTs: string, lookbackMs: number): string {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\.(\d{6})Z$/.exec(cursorTs);
  if (!match) {
    return new Date(Date.parse(cursorTs) - lookbackMs).toISOString().replace(/Z$/, '000Z');
  }
  const micros = match[2]!.slice(3); // preserve exact microsecond fraction
  const millis = Number(match[2]!.slice(0, 3));
  const baseMs = Date.parse(`${match[1]!}Z`) + millis;
  const shifted = new Date(Math.max(0, baseMs - lookbackMs)).toISOString(); // ...SSS Z
  return shifted.replace(/Z$/, `${micros}Z`);
}

/** Decodes and strictly validates an opaque keyset cursor for GET /api/matches/:id/chat. */
export function decodeChatCursor(raw: unknown, fieldName: string): ChatHistoryCursor {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 256) {
    throw new AppError(400, `Invalid "${fieldName}" cursor`, 'VALIDATION_ERROR');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw new AppError(400, `Invalid "${fieldName}" cursor`, 'VALIDATION_ERROR');
  }
  if (!isPlainObject(parsed)) {
    throw new AppError(400, `Invalid "${fieldName}" cursor`, 'VALIDATION_ERROR');
  }
  const { t, i } = parsed;
  if (typeof t !== 'string' || !CURSOR_TS_REGEX.test(t) || Number.isNaN(Date.parse(t))) {
    throw new AppError(400, `Invalid "${fieldName}" cursor timestamp`, 'VALIDATION_ERROR');
  }
  if (typeof i !== 'string' || !isUuid(i)) {
    throw new AppError(400, `Invalid "${fieldName}" cursor identifier`, 'VALIDATION_ERROR');
  }
  return { timestamp: t, id: i };
}

export function validateChatHistoryQuery(query: Record<string, unknown>): ChatHistoryQuery {
  let limit = DEFAULT_CHAT_HISTORY_LIMIT;
  if (query.limit !== undefined) {
    if (typeof query.limit !== 'string' || !/^\d+$/.test(query.limit.trim())) {
      throw new AppError(
        400,
        `Query "limit" must be an integer between 1 and ${MAX_CHAT_HISTORY_LIMIT}`,
        'VALIDATION_ERROR',
      );
    }
    const parsedLimit = Number(query.limit.trim());
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > MAX_CHAT_HISTORY_LIMIT) {
      throw new AppError(
        400,
        `Query "limit" must be an integer between 1 and ${MAX_CHAT_HISTORY_LIMIT}`,
        'VALIDATION_ERROR',
      );
    }
    limit = parsedLimit;
  }

  const hasBefore = query.before !== undefined;
  const hasAfter = query.after !== undefined;
  if (hasBefore && hasAfter) {
    throw new AppError(
      400,
      'Specify either "before" or "after" cursor, not both',
      'VALIDATION_ERROR',
    );
  }

  const before = hasBefore ? decodeChatCursor(query.before, 'before') : null;
  const after = hasAfter ? decodeChatCursor(query.after, 'after') : null;

  return { limit, before, after };
}
