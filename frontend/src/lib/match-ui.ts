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
