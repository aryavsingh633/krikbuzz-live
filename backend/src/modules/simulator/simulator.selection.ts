import type { InningsState } from '../scoring/index.js';

/**
 * Selects the next unused batter strictly by ascending batting order.
 * Returns null if the innings is on its final wicket (all other batters already batted/out).
 */
export function selectIncomingBatterId(state: InningsState): string | null {
  const candidates = Object.values(state.batters)
    .filter((b) => b.status === 'YET_TO_BAT')
    .sort((a, b) => a.battingOrder - b.battingOrder);

  return candidates[0]?.playerId ?? null;
}

/**
 * Selects a valid bowler for the upcoming delivery:
 * - Mid-over: keeps the active bowler unchanged (even after wides/no-balls).
 * - New over: picks among eligible bowlers (`canBowl = true`, `< maxOversPerBowler`,
 *   and `!== previousBowlerId`), preferring bowlers with fewer legal balls bowled so
 *   enough bowling options remain to finish a 20-over T20 innings.
 */
export function selectBowlerId(
  state: InningsState,
  random: () => number = Math.random,
): string {
  if (state.currentOver.deliveryCount > 0 && state.currentOver.bowlerId) {
    return state.currentOver.bowlerId;
  }

  const maxLegalBalls = state.config.maxOversPerBowler * state.config.legalBallsPerOver;
  const eligible = state.bowlingTeam.players
    .filter((p) => p.canBowl)
    .filter((p) => p.id !== state.previousBowlerId)
    .filter((p) => {
      const stats = state.bowlers[p.id];
      return stats !== undefined && stats.legalBalls < maxLegalBalls;
    });

  if (eligible.length === 0) {
    throw new Error('No eligible bowlers remain to complete the innings');
  }

  // Bias lightly toward less-bowled players so late overs never exhaust bowling quotas.
  const minLegalBalls = Math.min(...eligible.map((p) => state.bowlers[p.id]!.legalBalls));
  const pool = eligible.filter((p) => state.bowlers[p.id]!.legalBalls <= minLegalBalls + 6);
  const idx = Math.min(pool.length - 1, Math.floor(random() * pool.length));
  return pool[idx]!.id;
}
