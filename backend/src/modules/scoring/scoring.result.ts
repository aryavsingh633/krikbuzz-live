import { getRemainingLegalBalls } from './scoring.overs.js';
import type { InningsState, MatchResultOutcome } from './scoring.types.js';

/**
 * Deterministic match-result calculation from first and second innings state.
 * Never declares a tie while the chasing team still has legal balls and wickets available.
 */
export function calculateMatchResult(
  firstInnings: InningsState,
  secondInnings: InningsState | null,
): MatchResultOutcome {
  if (!secondInnings || secondInnings.status !== 'COMPLETED') {
    return { status: 'IN_PROGRESS' };
  }

  const firstTotal = firstInnings.totalRuns;
  const secondTotal = secondInnings.totalRuns;

  if (secondTotal > firstTotal) {
    const marginWickets = secondInnings.config.maxWickets - secondInnings.wickets;
    const ballsRemaining = getRemainingLegalBalls(
      secondInnings.legalBalls,
      secondInnings.config.maxOvers,
      secondInnings.config.legalBallsPerOver,
    );
    const wicketWord = marginWickets === 1 ? 'wicket' : 'wickets';
    const ballWord = ballsRemaining === 1 ? 'ball' : 'balls';
    return {
      status: 'WIN_BY_WICKETS',
      winnerTeamId: secondInnings.battingTeam.id,
      winnerTeamCode: secondInnings.battingTeam.code,
      marginWickets,
      ballsRemaining,
      summary: `${secondInnings.battingTeam.code} won by ${marginWickets} ${wicketWord} (${ballsRemaining} ${ballWord} left)`,
    };
  }

  if (secondTotal < firstTotal) {
    const marginRuns = firstTotal - secondTotal;
    const runWord = marginRuns === 1 ? 'run' : 'runs';
    return {
      status: 'WIN_BY_RUNS',
      winnerTeamId: firstInnings.battingTeam.id,
      winnerTeamCode: firstInnings.battingTeam.code,
      marginRuns,
      summary: `${firstInnings.battingTeam.code} won by ${marginRuns} ${runWord}`,
    };
  }

  return {
    status: 'TIE',
    summary: 'Match Tied',
  };
}
