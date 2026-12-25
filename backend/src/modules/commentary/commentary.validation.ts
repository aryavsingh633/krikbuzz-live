import { assertAllowedKeys, isPlainObject } from '../../utils/validators.js';
import { AiProviderError, parseModelJsonObject, type AiProviderName } from '../ai/index.js';
import type { CommentaryJobPayload } from './commentary.types.js';

export const MAX_COMMENTARY_LENGTH = 300;
const CONTROL_CHAR_REGEX = /[\u0000-\u001F\u007F\u2028\u2029]/; // eslint-disable-line no-control-regex

// Obvious unrecorded details that our simulator never records and commentary must never invent.
const FABRICATED_DETAIL_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: 'bowling_speed', regex: /\b(\d+\s*)?(mph|km\/h|kmph|kph|speed gun)\b/i },
  { label: 'weather', regex: /\b(weather|rain|drizzle|wind|humidity|cloud|sunshine)\b/i },
  { label: 'crowd', regex: /\b(crowd roars|standing ovation|deafening roar|stadium erupts)\b/i },
  {
    label: 'fielding_position',
    regex:
      /\b((?:through|to|into|past|at|over)\s+(?:the\s+)?(?:covers?|point)|mid-off|mid-on|deep square|third man|fine leg|gully|long-on|long-off|extra cover|square leg|backward point)\b/i,
  },
  {
    label: 'unrecorded_delivery_or_review',
    regex:
      /\b(yorker|bouncer|slower ball|googly|doosra|outside edge|inside edge|dropped catch|missed stumping|drs|ultraedge|hawk-eye|third umpire)\b/i,
  },
];

const WICKET_CLAIM_REGEX = /\b(wicket|bowled|caught|lbw|stumped|run[\s-]?out|dismissed|hit[\s-]?wicket|gone!|departs)\b/i;
const SIX_CLAIM_REGEX = /\b(six|6\s+runs|maximum)\b/i;
const FOUR_CLAIM_REGEX = /\b(four|4\s+runs)\b/i;
const BOUNDARY_CLAIM_REGEX = /\bboundary\b/i;

export interface ParsedCommentaryItem {
  seq: number;
  text: string;
}

export interface CommentaryFactCheckResult {
  valid: boolean;
  reason: string | null;
}

/**
 * Extracts and validates the batch commentary JSON envelope strictly.
 * Supports BOTH:
 * - Compact token-saving shape: `{ "c": [{ "s": integer, "t": string }] }`
 * - Legacy explicit shape:      `{ "commentaries": [{ "seq": integer, "text": string }] }`
 * Rejects unknown sequence numbers, duplicates, empty/oversized strings, and extra keys.
 */
export function parseCommentaryBatchResponse(
  rawContent: string,
  expectedSeqs: ReadonlySet<number>,
  provider: AiProviderName | null = null,
): {
  accepted: Map<number, string>;
  invalidSeqs: Set<number>;
} {
  const root = parseModelJsonObject(rawContent, provider);
  const isCompact = 'c' in root && !('commentaries' in root);
  try {
    assertAllowedKeys(root, new Set([isCompact ? 'c' : 'commentaries']));
  } catch {
    throw new AiProviderError('AI_INVALID_RESPONSE', 'Commentary envelope has unexpected keys', {
      provider,
      safeDetail: 'UNEXPECTED_KEYS',
    });
  }

  const list = isCompact ? root.c : root.commentaries;
  if (!Array.isArray(list)) {
    throw new AiProviderError('AI_INVALID_RESPONSE', 'Missing commentaries array', {
      provider,
      safeDetail: 'MISSING_ARRAY',
    });
  }

  const accepted = new Map<number, string>();
  const duplicates = new Set<number>();
  const seqKey = isCompact ? 's' : 'seq';
  const textKey = isCompact ? 't' : 'text';
  const allowedItemKeys = new Set([seqKey, textKey]);

  for (const item of list) {
    if (!isPlainObject(item)) continue;
    try {
      assertAllowedKeys(item, allowedItemKeys);
    } catch {
      continue;
    }
    const rawSeq = item[seqKey];
    const rawText = item[textKey];
    if (typeof rawSeq !== 'number' || !Number.isSafeInteger(rawSeq)) continue;
    if (!expectedSeqs.has(rawSeq)) continue; // Ignore unknown seqs strictly.
    if (typeof rawText !== 'string') continue;
    if (CONTROL_CHAR_REGEX.test(rawText)) continue;

    const trimmed = rawText.trim();
    const len = Array.from(trimmed).length;
    if (len < 3 || len > MAX_COMMENTARY_LENGTH) continue;

    if (accepted.has(rawSeq)) {
      duplicates.add(rawSeq);
      continue;
    }
    accepted.set(rawSeq, trimmed);
  }

  // Drop duplicated seqs completely so ambiguous outputs never persist.
  for (const dupSeq of duplicates) {
    accepted.delete(dupSeq);
  }

  const invalidSeqs = new Set<number>();
  for (const seq of expectedSeqs) {
    if (!accepted.has(seq)) invalidSeqs.add(seq);
  }

  return { accepted, invalidSeqs };
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function surnameOf(fullName: string): string {
  const parts = fullName.trim().split(/\s+/);
  return parts[parts.length - 1] ?? fullName;
}

/**
 * Deterministic factual grounding validator run AFTER JSON schema validation.
 * Rejects hallucinated wickets/boundaries/numbers/players and invented unrecorded details.
 */
export function validateCommentaryFacts(
  text: string,
  payload: CommentaryJobPayload,
): CommentaryFactCheckResult {
  // 1. Block obvious invented non-recorded match details.
  for (const rule of FABRICATED_DETAIL_PATTERNS) {
    if (rule.regex.test(text)) {
      return { valid: false, reason: `FABRICATED_${rule.label.toUpperCase()}` };
    }
  }

  // 2. Event consistency checks (wickets, fours, sixes, boundaries).
  if (!payload.isWicket && WICKET_CLAIM_REGEX.test(text)) {
    return { valid: false, reason: 'FALSE_WICKET_CLAIM' };
  }
  if (payload.isWicket && !/\b(out|wicket|bowled|caught|lbw|stumped|run[\s-]?out|dismissed|gone|departs|loses)\b/i.test(text)) {
    return { valid: false, reason: 'MISSING_WICKET_MENTION' };
  }
  if (payload.battingRuns !== 6 && SIX_CLAIM_REGEX.test(text)) {
    return { valid: false, reason: 'FALSE_SIX_CLAIM' };
  }
  if (payload.battingRuns !== 4 && FOUR_CLAIM_REGEX.test(text)) {
    return { valid: false, reason: 'FALSE_FOUR_CLAIM' };
  }
  if (!payload.isBoundary && payload.battingRuns < 4 && BOUNDARY_CLAIM_REGEX.test(text)) {
    return { valid: false, reason: 'FALSE_BOUNDARY_CLAIM' };
  }

  // 2b. Extras consistency (prevents claiming wide/no-ball/bye on a fair delivery).
  if (payload.extraType === 'NONE') {
    if (/\b(wide|no[\s-]?ball|leg[\s-]?bye|byes?)\b/i.test(text)) {
      return { valid: false, reason: 'FALSE_EXTRA_CLAIM' };
    }
  } else if (payload.extraType === 'WIDE' && /\b(no[\s-]?ball|leg[\s-]?bye)\b/i.test(text)) {
    return { valid: false, reason: 'CONTRADICTORY_EXTRA_CLAIM' };
  } else if (payload.extraType === 'NO_BALL' && /\bwide\b/i.test(text)) {
    return { valid: false, reason: 'CONTRADICTORY_EXTRA_CLAIM' };
  }

  // 2c. Contextual score-pair check: any X/Y score token MUST match exact runs/wickets after ball.
  const expectedScorePair = `${payload.scoreRunsAfter}/${payload.scoreWicketsAfter}`;
  const scorePairs = text.match(/\b\d+\/\d+\b/g) ?? [];
  for (const pair of scorePairs) {
    if (pair !== expectedScorePair) {
      return { valid: false, reason: `SCORE_PAIR_MISMATCH_${pair}` };
    }
  }

  // 2d. Contextual over-notation check: any X.Y decimal token must equal payload.overNotation.
  const decimals = text.match(/\b\d+\.\d+\b/g) ?? [];
  for (const dec of decimals) {
    if (dec !== payload.overNotation) {
      return { valid: false, reason: `OVER_NOTATION_MISMATCH_${dec}` };
    }
  }

  // 2e. Delivery runs binding: "<N> run(s)" (when not target/chase phrasing) must match this ball's runs.
  const runsMatches = text.matchAll(/\b(\d+)\s+runs?(?:\s+(needed|required|short|more|behind|ahead|to\s+win))?\b/gi);
  for (const m of runsMatches) {
    const val = Number(m[1]);
    const isChaseContext = Boolean(m[2]);
    if (isChaseContext) {
      if (payload.targetRuns !== null) {
        const needed = Math.max(0, payload.targetRuns - payload.scoreRunsAfter);
        if (val !== needed && val !== payload.targetRuns) {
          return { valid: false, reason: `CHASE_RUNS_MISMATCH_${val}` };
        }
      }
      continue;
    }
    if (val !== payload.battingRuns && val !== payload.totalRuns && val !== payload.extraRuns) {
      return { valid: false, reason: `DELIVERY_RUNS_MISMATCH_${val}` };
    }
  }

  // 2f. Explicit innings reference check.
  const inningsRef = /\b(\d+)(?:st|nd|rd|th)?\s+innings\b|\binnings\s+(\d+)\b/gi;
  for (const m of text.matchAll(inningsRef)) {
    const innNum = Number(m[1] ?? m[2]);
    if (innNum !== payload.inningsNumber) {
      return { valid: false, reason: `INNINGS_MISMATCH_${innNum}` };
    }
  }

  // 3. Numerical claim verification: every integer/decimal token must match verified facts.
  const completedOvers = Math.floor(payload.legalBallsAfter / 6);
  const ballInCompleted = payload.legalBallsAfter % 6;
  const allowedNumbers = new Set<string>([
    String(payload.seq),
    String(payload.cycleNumber),
    String(payload.inningsNumber),
    String(payload.overNumber),
    String(Math.max(0, payload.overNumber - 1)),
    String(payload.ballInOver),
    String(payload.deliveryIndexInOver),
    String(payload.battingRuns),
    String(payload.extraRuns),
    String(payload.totalRuns),
    String(payload.scoreRunsAfter),
    String(payload.scoreWicketsAfter),
    String(payload.legalBallsAfter),
    String(completedOvers),
    String(ballInCompleted),
    payload.overNotation,
    `${payload.scoreRunsAfter}/${payload.scoreWicketsAfter}`,
  ]);
  if (payload.targetRuns !== null) {
    allowedNumbers.add(String(payload.targetRuns));
    allowedNumbers.add(String(Math.max(0, payload.targetRuns - payload.scoreRunsAfter)));
  }

  const numberTokens = text.match(/\d+(?:\.\d+)?/g) ?? [];
  for (const token of numberTokens) {
    if (!allowedNumbers.has(token)) {
      return { valid: false, reason: `UNVERIFIED_NUMBER_${token}` };
    }
  }

  // 4. Reject mentioning a different player from the match squad (prevents player swaps).
  if (payload.otherSquadNames && payload.otherSquadNames.length > 0) {
    const allowedSurnames = new Set(
      [payload.batter, payload.nonStriker, payload.bowler, payload.dismissedPlayer]
        .filter((n): n is string => Boolean(n))
        .map((n) => surnameOf(n).toLowerCase()),
    );
    for (const other of payload.otherSquadNames) {
      const surname = surnameOf(other);
      if (surname.length < 3 || allowedSurnames.has(surname.toLowerCase())) continue;
      if (new RegExp(`\\b${escapeRegex(surname)}\\b`, 'i').test(text)) {
        return { valid: false, reason: 'WRONG_PLAYER_REFERENCE' };
      }
    }
  }

  return { valid: true, reason: null };
}
