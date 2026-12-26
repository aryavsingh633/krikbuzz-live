import type { BallEvent } from '../types/realtime';

export interface OverSummaryGroup {
  key: string;
  cycleNumber: number;
  innings: number;
  over: number;
  totalRuns: number;
  wickets: number;
  deliveries: Array<{ seq: number; eventCode: string; isWicket: boolean }>;
}

/**
 * Pure presentation helper grouping already-received live deliveries by over
 * (ordered newest over first, deliveries chronological within each over).
 * Does not recalculate any match-level cricket statistics.
 */
export function groupRecentOvers(
  recentBalls: ReadonlyArray<BallEvent>,
  maxOvers = 4,
): OverSummaryGroup[] {
  const map = new Map<string, OverSummaryGroup>();
  // recentBalls arrives newest-first; iterate oldest-first so balls inside each over stay chronological.
  for (let i = recentBalls.length - 1; i >= 0; i -= 1) {
    const b = recentBalls[i]!;
    const key = `${b.cycleNumber}:${b.innings}:${b.over}`;
    let group = map.get(key);
    if (!group) {
      group = {
        key,
        cycleNumber: b.cycleNumber,
        innings: b.innings,
        over: b.over,
        totalRuns: 0,
        wickets: 0,
        deliveries: [],
      };
      map.set(key, group);
    }
    group.totalRuns += b.totalRuns;
    if (b.isWicket) group.wickets += 1;
    group.deliveries.push({ seq: b.seq, eventCode: b.eventCode, isWicket: b.isWicket });
  }
  return [...map.values()].reverse().slice(0, maxOvers);
}

/**
 * Pure keyboard navigation calculator for WAI-ARIA horizontal tablists.
 */
export function getNextTabIndex(
  currentIndex: number,
  totalTabs: number,
  key: string,
): number | null {
  if (totalTabs <= 0) return null;
  switch (key) {
    case 'ArrowRight':
      return (currentIndex + 1) % totalTabs;
    case 'ArrowLeft':
      return (currentIndex - 1 + totalTabs) % totalTabs;
    case 'Home':
      return 0;
    case 'End':
      return totalTabs - 1;
    default:
      return null;
  }
}

export function getSafeRedirectPath(state: unknown): string {
  if (typeof state === 'object' && state !== null && 'from' in state) {
    const raw = (state as { from?: unknown }).from;
    if (typeof raw === 'string' && raw.startsWith('/') && !raw.startsWith('//')) {
      return raw;
    }
  }
  return '/';
}

export type MatchTabId =
  | 'live'
  | 'scorecard'
  | 'commentary'
  | 'stats'
  | 'predictions'
  | 'leaderboard'
  | 'chat'
  | 'ask';

const VALID_MATCH_TABS = new Set<MatchTabId>([
  'live',
  'scorecard',
  'commentary',
  'stats',
  'predictions',
  'leaderboard',
  'chat',
  'ask',
]);

/** Validates `?tab=` query strings against the existing LiveMatchPage tab set. */
export function parseMatchTabId(raw: string | null | undefined): MatchTabId {
  if (!raw) return 'live';
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'overview') return 'live';
  return VALID_MATCH_TABS.has(normalized as MatchTabId) ? (normalized as MatchTabId) : 'live';
}

/**
 * Filters a newest-first delivery buffer strictly to the active cycle & innings,
 * returning up to `limit` deliveries in chronological (left-to-right) order for scoreboard strips.
 */
export function getRecentCycleInningsBalls(
  recentBalls: ReadonlyArray<BallEvent>,
  cycleNumber: number,
  inningsNumber: number | null | undefined,
  limit = 8,
): BallEvent[] {
  if (inningsNumber === null || inningsNumber === undefined || limit <= 0) return [];
  const filtered: BallEvent[] = [];
  for (const ball of recentBalls) {
    if (ball.cycleNumber === cycleNumber && ball.innings === inningsNumber) {
      filtered.push(ball);
      if (filtered.length >= limit) break;
    }
  }
  return filtered.reverse();
}

/**
 * Computes visual chase progress strictly from runs scored vs target (clamped 0..100).
 * This is NOT a win-probability model; returns null when no active target exists.
 */
export function calculateChaseProgress(
  runs: number,
  target: number | null | undefined,
): number | null {
  if (target === null || target === undefined || !Number.isFinite(target) || target <= 0) {
    return null;
  }
  if (!Number.isFinite(runs) || runs <= 0) return 0;
  return Math.min(100, Math.round((runs / target) * 100));
}

/**
 * Resolves a human-readable match state label distinguishing live, completed, tie,
 * and all-out conditions strictly from canonical server values.
 */
export function formatInningsEndState(params: {
  wickets: number;
  maxOvers: number;
  legalBalls: number;
  target: number | null;
  runsRequired?: number | null;
  resultSummary?: string | null;
}): string | null {
  if (params.resultSummary) {
    if (/tie/i.test(params.resultSummary)) return 'Match Tied';
    return params.resultSummary;
  }
  if (params.target !== null && params.runsRequired === 0) return 'Target achieved';
  if (params.wickets >= 10) return 'All out';
  if (params.maxOvers > 0 && params.legalBalls >= params.maxOvers * 6) return 'Innings complete';
  return null;
}

/** Derives concise 1–2 letter uppercase initials from a user display name. */
export function getUserInitials(name: string): string {
  const parts = name
    .trim()
    .split(/\s+/)
    .filter((p) => p.length > 0);
  if (parts.length === 0) return 'KB';
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ''}${parts[parts.length - 1]![0] ?? ''}`.toUpperCase();
}

/**
 * Formats an authoritative second-innings chase summary strictly from persisted fields.
 * Returns null if chase fields are absent or the innings is not chasing a target.
 */
export function formatChaseRequirement(params: {
  target: number | null;
  runsRequired?: number | null;
  remainingLegalBalls?: number;
  resultSummary?: string | null;
}): string | null {
  if (params.resultSummary) return null;
  if (params.target === null) return null;
  if (
    typeof params.runsRequired === 'number' &&
    params.runsRequired > 0 &&
    typeof params.remainingLegalBalls === 'number' &&
    params.remainingLegalBalls >= 0
  ) {
    return `Need ${params.runsRequired} run${params.runsRequired === 1 ? '' : 's'} from ${params.remainingLegalBalls} ball${params.remainingLegalBalls === 1 ? '' : 's'}`;
  }
  return `Target ${params.target}`;
}

export type PrimaryNavKey = 'home' | 'matches' | 'leaderboard' | 'profile' | 'admin';

/** Resolves the single active navigation item across desktop header and mobile bottom bar. */
export function getActiveNavKey(pathname: string, search: string): PrimaryNavKey | null {
  if (pathname === '/') return 'home';
  if (pathname === '/profile') return 'profile';
  if (pathname === '/admin') return 'admin';
  if (pathname.startsWith('/matches/')) {
    const params = new URLSearchParams(search);
    return params.get('tab') === 'leaderboard' ? 'leaderboard' : 'matches';
  }
  return null;
}
