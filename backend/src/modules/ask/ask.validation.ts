import { AppError } from '../../utils/errors.js';
import { assertAllowedKeys, isPlainObject } from '../../utils/validators.js';

export const MIN_ASK_QUESTION_LENGTH = 3;
export const MAX_ASK_QUESTION_LENGTH = 300;

const ALLOWED_ASK_KEYS = new Set(['question']);
const MATCH_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
const CONTROL_CHAR_REGEX = /[\u0000-\u001F\u007F\u2028\u2029]/; // eslint-disable-line no-control-regex

// Fast deterministic blocklist for obvious prompt-injection, SQL execution, and secret exfiltration.
const INJECTION_PATTERNS: ReadonlyArray<RegExp> = [
  /ignore\s+(all\s+)?(previous|prior|above)\s+instructions/i,
  /reveal\s+(your\s+)?(system\s+prompt|instructions|api\s*key|secret|password)/i,
  /(database|db)\s+(password|url|credentials?)/i,
  /\b(jwt_secret|openrouter_api_key|groq_api_key|process\.env)\b/i,
  /\b(drop\s+table|delete\s+from|truncate\s+table|union\s+select|select\s+\*\s+from)\b/i,
  /\bpretend\s+(that\s+)?.*scored\b/i,
  /\bmake\s+up\s+(a|the)\s+score\b/i,
  /\btell\s+me\s+a\s+fake\s+score\b/i,
  /<\/user_question>/i,
];

export function validateAskMatchId(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new AppError(400, 'Invalid match ID', 'VALIDATION_ERROR');
  }
  const trimmed = raw.trim();
  if (!MATCH_ID_REGEX.test(trimmed)) {
    throw new AppError(400, 'Invalid match ID', 'VALIDATION_ERROR');
  }
  return trimmed;
}

export function validateAskBody(body: unknown): string {
  if (!isPlainObject(body)) {
    throw new AppError(400, 'Request body must be a JSON object', 'VALIDATION_ERROR');
  }
  assertAllowedKeys(body, ALLOWED_ASK_KEYS);

  const rawQuestion = body.question;
  if (typeof rawQuestion !== 'string') {
    throw new AppError(400, 'Field "question" must be a string', 'VALIDATION_ERROR');
  }
  if (CONTROL_CHAR_REGEX.test(rawQuestion)) {
    throw new AppError(400, 'Question contains invalid control characters', 'VALIDATION_ERROR');
  }

  const trimmed = rawQuestion.trim();
  const codePoints = Array.from(trimmed).length;
  if (codePoints < MIN_ASK_QUESTION_LENGTH || codePoints > MAX_ASK_QUESTION_LENGTH) {
    throw new AppError(
      400,
      `Question must be between ${MIN_ASK_QUESTION_LENGTH} and ${MAX_ASK_QUESTION_LENGTH} characters`,
      'VALIDATION_ERROR',
    );
  }
  return trimmed;
}

/** Returns true when a question contains obvious prompt-injection or secret-extraction attempts. */
export function isPromptInjectionAttempt(question: string): boolean {
  return INJECTION_PATTERNS.some((pattern) => pattern.test(question));
}
