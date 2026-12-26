import { isPlainObject } from '../../utils/validators.js';
import type {
  InningsSummaryContext,
  InningsSummaryFact,
  InningsSummaryHighlight,
} from './innings-summary.types.js';

export interface SummaryValidationResult {
  readonly valid: boolean;
  readonly highlights: InningsSummaryHighlight[];
  readonly reason: string | null;
}

const MAX_TITLE_LEN = 70;
const MIN_TITLE_LEN = 3;
const MAX_DESC_LEN = 240;
const MIN_DESC_LEN = 12;

// Rejects speculative shot, fielding, atmospheric, partnership, non-numeric achievement, or historical claims.
const UNSUPPORTED_TERMS_REGEX =
  /\b(cover drive|square cut|pull shot|hook shot|sweep shot|scoop shot|flick|straight drive|lofted drive|mid[- ]?off|mid[- ]?on|mid[- ]?wicket|fine leg|third man|deep square|long[- ]?on|long[- ]?off|backward point|extra cover|silly point|slip|gully|yorker|bouncer|slower ball|googly|doosra|reverse swing|km\/?h|mph|partnership|stand of|record|historic|history|all[- ]?time|legendary|masterclass|world[- ]?class|unstoppable|brilliant spell|clinical win|dominant victory|match[- ]?winning|game[- ]?changing|hat[- ]?trick|fifer|five[- ]?for|five[- ]?wicket haul|century stand|crowd|stadium|roar|weather|rain|pitch|dew|turning point|man of the match|player of the match|mvp|trophy|tournament|series|playoff|semi[- ]?final|qualifier)\b/i;

// Claims that are NEVER valid in first innings (establishing a target of totalRuns+1 IS handled explicitly).
const FIRST_INNINGS_FORBIDDEN_RESULT_REGEX =
  /\b(chased|chasing|won by|victory|tied match|match tied|match winner|sealed the win)\b/i;

const EXTERNAL_TEAMS_REGEX =
  /\b(england|pakistan|new zealand|south africa|sri lanka|bangladesh|afghanistan|west indies|ireland|zimbabwe|netherlands|scotland|eng|pak|rsa|ban|afg|zim|ned|sco)\b/i;

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'for', 'of', 'in', 'to', 'with', 'on', 'at', 'by', 'from', 'as',
  'was', 'were', 'is', 'are', 'that', 'this', 'their', 'they', 'his', 'her', 'its', 'it', 'over',
  'innings', 'runs', 'run', 'wickets', 'wicket', 'balls', 'ball', 'team', 'scored', 'finished',
]);

function stripControlChars(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) out += value[i];
    else if (code === 0x09 || code === 0x0a) out += ' ';
  }
  return out.replace(/\s+/g, ' ').trim();
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function contentTokens(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
  return new Set(words);
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const tok of a) {
    if (b.has(tok)) inter += 1;
  }
  return inter / (a.size + b.size - inter);
}

function matchesNumericSet(value: number, allowed: readonly number[]): boolean {
  return allowed.some((a) => Math.abs(a - value) <= 0.051);
}

/**
 * Validates every slash figure (e.g. "165/6"), over notation, and standalone number strictly
 * against the REFERENCED fact's own allowlist (never against numbers anywhere in the innings).
 * For Innings 1 `INNINGS_TOTAL`, explicitly permits `"target of <totalRuns + 1>"`.
 */
function validateNumbersForFact(
  text: string,
  fact: InningsSummaryFact,
  context: InningsSummaryContext,
): string | null {
  const lower = text.toLowerCase();
  const slashMatches = text.match(/\b\d+\/\d+\b/g) ?? [];
  let stripped = text;

  // 1. Exact slash-separated scores or bowling figures (e.g., "165/6", "2/14") FIRST so
  //    subsequent target/chase patterns never misread a score like "reached 190/6" as a target.
  for (const fig of slashMatches) {
    if (!fact.allowedFigures.includes(fig)) {
      return `Unsupported figure "${fig}" for fact ${fact.factId}`;
    }
    stripped = stripped.replace(fig, ' ');
  }

  // 2. Contextual target validation (Innings 1 sets totalRuns+1; Innings 2 references targetRuns).
  //    Validates target strictly in target/chase grammar so a target number cannot pass as
  //    runs scored or wickets elsewhere in the sentence.
  const expectedTarget =
    fact.expectedTargetRuns !== undefined
      ? fact.expectedTargetRuns
      : context.snapshot.inningsNumber === 1 && fact.factId === 'INNINGS_TOTAL'
        ? context.snapshot.totalRuns + 1
        : null;
  if (expectedTarget !== null) {
    // Pattern A: verb/noun prefix followed by target number (e.g. "target of 201", "target: 201",
    // "chased down 201", "overhauled 201", "fell short of 201", "chase of 201", "needed 201").
    const targetAfterRe =
      /\b(?:(?:victory\s+)?target(?:\s+(?:score\s+)?(?:of|was|is|set\s+at|stood\s+at)|:)?|chas(?:e|ed|ing)(?:\s+(?:down|a|the))?(?:\s+target(?:\s+of)?|\s+of)?|overhaul(?:ed|ing)?|surpass(?:ed|ing)?|defend(?:ed|ing)?|needed|(?:fell|falling)\s+short\s+of|passing|passed)\s+(\d+)\b(?!\/)/gi;
    // Pattern B: target number preceding "target" or "-run target/chase" (e.g. "201 target", "201-run target").
    const targetBeforeRe = /\b(\d+)(?:-run)?\s+(?:victory\s+)?(?:target|chase)\b/gi;
    let m: RegExpExecArray | null;
    while ((m = targetAfterRe.exec(stripped)) !== null) {
      if (Number(m[1]) !== expectedTarget) {
        return `Target claim "${m[1]}" does not match ${expectedTarget} for fact ${fact.factId}`;
      }
    }
    while ((m = targetBeforeRe.exec(stripped)) !== null) {
      if (Number(m[1]) !== expectedTarget) {
        return `Target claim "${m[1]}" does not match ${expectedTarget} for fact ${fact.factId}`;
      }
    }
    stripped = stripped.replace(targetAfterRe, ' ').replace(targetBeforeRe, ' ');
  }

  // 3. Decimal over notations (e.g., "17.0", "3.2") and decimal rates (RR/SR/econ).
  const decMatches = stripped.match(/\b\d+\.\d+\b/g) ?? [];
  for (const dec of decMatches) {
    if (fact.allowedOvers.includes(dec)) {
      stripped = stripped.replace(dec, ' ');
      continue;
    }
    const num = Number(dec);
    if (!Number.isFinite(num) || !matchesNumericSet(num, fact.allowedNumbers)) {
      return `Unsupported decimal "${dec}" for fact ${fact.factId}`;
    }
    stripped = stripped.replace(dec, ' ');
  }

  // 4. Contextual over phrases — strictly binds integer overs and remaining legal balls to
  //    over-unit grammar so "17 overs" passes for 102 legal balls while "17 wickets" fails.
  if (fact.expectedCompletedOvers !== undefined && fact.expectedCompletedOvers !== null) {
    const completedOvers = fact.expectedCompletedOvers;
    const remBalls = fact.expectedRemainingBalls ?? 0;

    // 4a. Explicit "<overs> overs and <balls> ball(s)" phrasing (exact incomplete over match).
    const oversAndBallsRe = /\b(\d+)\s+(?:completed\s+|full\s+)?overs?\s*(?:and|,)\s*(\d+)\s+balls?\b/gi;
    let m: RegExpExecArray | null;
    while ((m = oversAndBallsRe.exec(stripped)) !== null) {
      if (Number(m[1]) !== completedOvers || Number(m[2]) !== remBalls) {
        return `Over/ball claim "${m[1]} overs ${m[2]} balls" does not match ${completedOvers}.${remBalls} for fact ${fact.factId}`;
      }
    }
    stripped = stripped.replace(oversAndBallsRe, ' ');

    // 4b. Explicit "<maxOvers>-over" or "of <maxOvers> overs" match-length phrasing (INNINGS_TOTAL/CHASE_OUTCOME).
    if (fact.expectedMaxOvers !== undefined && fact.expectedMaxOvers !== null) {
      const maxOv = fact.expectedMaxOvers;
      const matchLenRe = /\b(?:of\s+(\d+)\s+overs?|(\d+)-over)\b/gi;
      while ((m = matchLenRe.exec(stripped)) !== null) {
        const val = Number(m[1] ?? m[2]);
        if (val !== maxOv) {
          return `Scheduled over limit "${val}" does not match ${maxOv} for fact ${fact.factId}`;
        }
      }
      stripped = stripped.replace(matchLenRe, ' ');
    }

    // 4c. Integer "<N> over(s)/ov" phrasing (e.g., "17 overs", "14 overs", "3 overs", "3 ov").
    //     Only accepts bare integer N when remBalls === 0, OR when qualified with completed/full
    //     so rounding 17.4 down to "in 17 overs" is rejected as inaccurate!
    const intOversRe = /\b(\d+)\s*(completed\s+|full\s+)?(?:overs?|ov)\b/gi;
    while ((m = intOversRe.exec(stripped)) !== null) {
      const claimedOvers = Number(m[1]);
      const isQualified = Boolean(m[2]);
      const matchesExact = remBalls === 0 && claimedOvers === completedOvers;
      const matchesQualified = isQualified && claimedOvers === completedOvers;
      const matchesMaxScheduled =
        !isQualified &&
        fact.expectedMaxOvers !== undefined &&
        fact.expectedMaxOvers !== null &&
        claimedOvers === fact.expectedMaxOvers &&
        remBalls === 0 &&
        completedOvers === fact.expectedMaxOvers;
      if (!matchesExact && !matchesQualified && !matchesMaxScheduled) {
        return `Unsupported integer overs "${claimedOvers}" (actual ${completedOvers}.${remBalls}) for fact ${fact.factId}`;
      }
    }
    stripped = stripped.replace(intOversRe, ' ');
  }

  // 5. Remove benign ordinal innings markers when they match the actual innings number.
  stripped = stripped.replace(/\b(1st|2nd)\b/gi, (match) => {
    const expected = lower.includes('1st') && match.toLowerCase() === '1st' ? 1 : 2;
    return fact.allowedNumbers.includes(expected) ? ' ' : match;
  });

  // 6. All remaining standalone integers must match the fact's own strict numeric allowlist.
  const intMatches = stripped.match(/\b\d+\b/g) ?? [];
  for (const tok of intMatches) {
    const num = Number(tok);
    if (!Number.isFinite(num) || !matchesNumericSet(num, fact.allowedNumbers)) {
      return `Unsupported number "${tok}" for fact ${fact.factId}`;
    }
  }
  return null;
}

/**
 * Checks player, team, innings, and factLine-consistency claims against the single referenced fact.
 */
function validateEntitiesForFact(
  text: string,
  fact: InningsSummaryFact,
  context: InningsSummaryContext,
): string | null {
  const allowedPlayers = new Set(fact.playerNames.map((n) => n.toLowerCase()));
  for (const player of context.allPlayerNames) {
    if (allowedPlayers.has(player.toLowerCase())) continue;
    const regex = new RegExp(`\\b${escapeRegExp(player)}\\b`, 'i');
    if (regex.test(text)) {
      return `Unexpected player "${player}" referenced for fact ${fact.factId}`;
    }
    const parts = player.split(/\s+/).filter((p) => p.length >= 4);
    const last = parts[parts.length - 1];
    if (last) {
      const sharesLastWithAllowed = [...allowedPlayers].some((ap) =>
        ap.toLowerCase().includes(last.toLowerCase()),
      );
      if (!sharesLastWithAllowed) {
        const lastRegex = new RegExp(`\\b${escapeRegExp(last)}\\b`, 'i');
        if (lastRegex.test(text)) {
          return `Unexpected player surname "${last}" referenced for fact ${fact.factId}`;
        }
      }
    }
  }

  // Reject unrelated external teams (excluding teams actually in this match).
  const matchTeamSet = new Set(
    [...context.allTeamCodes, ...context.allTeamNames].map((t) => t.toLowerCase()),
  );
  const extMatch = EXTERNAL_TEAMS_REGEX.exec(text);
  if (extMatch && !matchTeamSet.has(extMatch[0].toLowerCase())) {
    return `Unrelated team "${extMatch[0]}" referenced for fact ${fact.factId}`;
  }

  // Enforce fact-level team ownership (e.g. prevent crediting bowling team for batting leader).
  const allowedTeams = new Set(fact.teamCodes.map((t) => t.toLowerCase()));
  for (const teamToken of [...context.allTeamCodes, ...context.allTeamNames]) {
    if (allowedTeams.has(teamToken.toLowerCase())) continue;
    const teamRegex = new RegExp(`\\b${escapeRegExp(teamToken)}\\b`, 'i');
    if (teamRegex.test(text)) {
      return `Unexpected team "${teamToken}" referenced for fact ${fact.factId}`;
    }
  }

  // Enforce innings reference accuracy (allow Innings 1 to state the target it established).
  if (context.snapshot.inningsNumber === 1) {
    if (/\b(second innings|2nd innings)\b/i.test(text)) {
      return 'First innings summary cannot reference second innings';
    }
    if (FIRST_INNINGS_FORBIDDEN_RESULT_REGEX.test(text)) {
      return 'First innings summary cannot make chase success or match-winner claims';
    }
    if (/\btarget\b/i.test(text) && fact.factId !== 'INNINGS_TOTAL') {
      return `Innings 1 highlight ${fact.factId} cannot discuss targets`;
    }
  } else if (/\b(first innings|1st innings)\b/i.test(text) && fact.category !== 'chase_outcome') {
    return `Innings 2 highlight ${fact.factId} cannot reference first innings`;
  } else if (fact.category === 'chase_outcome') {
    const outcome = context.snapshot.chaseOutcome;
    if (outcome === 'WON_BY_WICKETS' && /\bwon by \d+ runs?\b/i.test(text)) {
      return 'Chase outcome is won by wickets, not runs';
    }
    if (outcome === 'WON_BY_RUNS' && /\bwon by \d+ wickets?\b/i.test(text)) {
      return 'Chase outcome is won by runs, not wickets';
    }
    if (outcome === 'TIED' && /\bwon by\b/i.test(text)) {
      return 'Match was tied; cannot claim a victory margin';
    }
  }

  // Contradiction guards ensuring accepted description matches authoritative `factLine` semantics.
  if (fact.category === 'top_batter' && context.snapshot.highestScorer) {
    const b = context.snapshot.highestScorer;
    if (b.isOut && /\b(not out|unbeaten|remained unbeaten)\b/i.test(text)) {
      return `Contradicts dismissal status: ${b.name} was out`;
    }
    if (!b.isOut && /\b(dismissed|got out|fell)\b/i.test(text)) {
      return `Contradicts dismissal status: ${b.name} was not out`;
    }
    if (b.runs < 50 && /\b(half[- ]?century|fifty)\b/i.test(text)) {
      return `Contradicts score: ${b.name} did not reach a half-century`;
    }
    if (b.runs < 100 && /\bcentury\b/i.test(text)) {
      return `Contradicts score: ${b.name} did not reach a century`;
    }
    if (b.runs > 0 && /\bduck\b/i.test(text)) {
      return `Contradicts score: ${b.name} scored ${b.runs}`;
    }
    if (b.sixes === 0 && /\b(sixes|maximums?)\b/i.test(text) && !/\b(0|no|zero)\s+sixes\b/i.test(text)) {
      return `Contradicts boundary count: ${b.name} hit 0 sixes`;
    }
    if (b.fours === 0 && /\bfours\b/i.test(text) && !/\b(0|no|zero)\s+fours\b/i.test(text)) {
      return `Contradicts boundary count: ${b.name} hit 0 fours`;
    }
  } else if (fact.category === 'best_bowler' && context.snapshot.bestBowler) {
    const bw = context.snapshot.bestBowler;
    if (bw.maidens === 0 && /\bmaidens?\b/i.test(text)) {
      return `Contradicts bowling stats: ${bw.name} bowled 0 maidens`;
    }
    if (bw.wickets === 0 && /\b(took \d+ wicket|struck|dismissed|wickets?)\b/i.test(text) && !/\b(0|no|zero|without)\s+wickets?\b/i.test(text)) {
      return `Contradicts bowling stats: ${bw.name} took 0 wickets`;
    }
  } else if (fact.category === 'boundaries') {
    if (context.snapshot.boundaries.sixes === 0 && /\b(sixes|maximums?)\b/i.test(text) && !/\b(0|no|zero)\s+sixes\b/i.test(text)) {
      return 'Contradicts boundaries: innings had 0 sixes';
    }
    if (context.snapshot.boundaries.fours === 0 && /\bfours\b/i.test(text) && !/\b(0|no|zero)\s+fours\b/i.test(text)) {
      return 'Contradicts boundaries: innings had 0 fours';
    }
  }

  return null;
}

/**
 * Strictly validates structured LLM JSON output for an innings summary.
 * Rejects missing fields, wrong highlight counts, duplicate/paraphrased highlights,
 * invalid fact IDs, swapped player-stat/team associations, contradictions with `factLine`,
 * unsupported numbers, and fabricated cricket terminology.
 */
export function parseAndValidateInningsSummary(
  rawContent: string,
  context: InningsSummaryContext,
): SummaryValidationResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawContent);
  } catch {
    return { valid: false, highlights: [], reason: 'INVALID_JSON' };
  }

  if (!isPlainObject(parsed) || !Array.isArray(parsed.highlights)) {
    return { valid: false, highlights: [], reason: 'MISSING_HIGHLIGHTS_ARRAY' };
  }
  if (parsed.highlights.length !== 3) {
    return {
      valid: false,
      highlights: [],
      reason: `EXPECTED_3_HIGHLIGHTS_GOT_${parsed.highlights.length}`,
    };
  }

  const factMap = new Map(context.allowlistedFacts.map((f) => [f.factId, f]));
  const distinctAvailableCategories = new Set(context.allowlistedFacts.map((f) => f.category));
  const usedFactIds = new Set<string>();
  const usedCategories = new Set<string>();
  const usedTitles = new Set<string>();
  const descTokenSets: Array<Set<string>> = [];
  const accepted: InningsSummaryHighlight[] = [];

  for (const item of parsed.highlights) {
    if (!isPlainObject(item)) {
      return { valid: false, highlights: [], reason: 'HIGHLIGHT_NOT_OBJECT' };
    }
    if (
      typeof item.factId !== 'string' ||
      typeof item.title !== 'string' ||
      typeof item.description !== 'string'
    ) {
      return { valid: false, highlights: [], reason: 'HIGHLIGHT_MISSING_FIELDS' };
    }

    const fact = factMap.get(item.factId.trim());
    if (!fact) {
      return { valid: false, highlights: [], reason: `UNKNOWN_FACT_ID_${item.factId.trim()}` };
    }
    if (usedFactIds.has(fact.factId)) {
      return { valid: false, highlights: [], reason: `DUPLICATE_FACT_ID_${fact.factId}` };
    }
    if (distinctAvailableCategories.size >= 3 && usedCategories.has(fact.category)) {
      return { valid: false, highlights: [], reason: `DUPLICATE_CATEGORY_${fact.category}` };
    }

    const title = stripControlChars(item.title);
    const description = stripControlChars(item.description);
    if (title.length < MIN_TITLE_LEN || title.length > MAX_TITLE_LEN) {
      return { valid: false, highlights: [], reason: `INVALID_TITLE_LENGTH_${fact.factId}` };
    }
    if (description.length < MIN_DESC_LEN || description.length > MAX_DESC_LEN) {
      return { valid: false, highlights: [], reason: `INVALID_DESCRIPTION_LENGTH_${fact.factId}` };
    }

    const normTitle = title.toLowerCase();
    if (usedTitles.has(normTitle)) {
      return { valid: false, highlights: [], reason: `DUPLICATE_TITLE_${fact.factId}` };
    }

    const combined = `${title} ${description}`;
    if (UNSUPPORTED_TERMS_REGEX.test(combined)) {
      return { valid: false, highlights: [], reason: `UNSUPPORTED_TERM_${fact.factId}` };
    }

    const entityErr = validateEntitiesForFact(combined, fact, context);
    if (entityErr) {
      return { valid: false, highlights: [], reason: entityErr };
    }

    const numErr = validateNumbersForFact(combined, fact, context);
    if (numErr) {
      return { valid: false, highlights: [], reason: numErr };
    }

    const tokSet = contentTokens(description);
    for (const prev of descTokenSets) {
      if (jaccardSimilarity(tokSet, prev) >= 0.55) {
        return { valid: false, highlights: [], reason: `DUPLICATE_SIMILAR_HIGHLIGHT_${fact.factId}` };
      }
    }

    usedFactIds.add(fact.factId);
    usedCategories.add(fact.category);
    usedTitles.add(normTitle);
    descTokenSets.push(tokSet);
    accepted.push({
      factId: fact.factId,
      category: fact.category,
      title,
      description,
      // Always attach the deterministic server-formatted fact line for exact numeric grounding.
      factLine: fact.factLine,
    });
  }

  return { valid: true, highlights: accepted, reason: null };
}
