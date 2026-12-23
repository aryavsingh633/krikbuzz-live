import type { SnapshotReader } from './ask.statistics.js';
import type { AskClassifiedIntent } from './ask.types.js';

export const REFUSAL_MESSAGE = "I don't have enough match data to answer that question.";

/**
 * Deterministic numeric & entity fact validator.
 * Even though our default Ask path formats numbers deterministically, this verifier guards
 * against any future phrasing step or accidental numeric mismatch.
 */
export function validateGroundedAnswer(
  text: string,
  allowedNumbers: ReadonlySet<string>,
): boolean {
  const tokens = text.match(/\d+(?:\.\d+)?/g) ?? [];
  for (const token of tokens) {
    if (!allowedNumbers.has(token)) {
      return false;
    }
  }
  return true;
}

/**
 * Constructs a strictly verified, natural-language answer exclusively from a consistent
 * REPEATABLE READ PostgreSQL snapshot. Every number comes directly from verified statistics.
 */
export function formatGroundedAnswer(
  classified: AskClassifiedIntent,
  reader: SnapshotReader,
): { answer: string; grounded: boolean } {
  const score = reader.getMatchScore();
  const ctx = reader.context;
  const tag = score
    ? `(Cycle #${score.cycleNumber}, Innings ${score.inningsNumber}, ${score.overs} ov, Seq #${ctx.lastSeq})`
    : `(Cycle #${ctx.activeCycle.cycleNumber}, Seq #${ctx.lastSeq})`;

  switch (classified.intent) {
    case 'UNSUPPORTED':
      return { answer: REFUSAL_MESSAGE, grounded: false };

    case 'CURRENT_SCORE': {
      if (!score) return { answer: REFUSAL_MESSAGE, grounded: false };
      const freeHit = score.isFreeHit ? ' Free hit is active.' : '';
      const targetPart =
        score.targetRuns !== null && score.runsRequired !== null
          ? ` Target is ${score.targetRuns} (${score.runsRequired} needed off ${score.remainingLegalBalls} balls).`
          : '';
      return {
        answer: `${score.battingTeamName} are ${score.runs}/${score.wickets} in ${score.overs} overs against ${score.bowlingTeamName}.${targetPart}${freeHit} ${tag}`,
        grounded: true,
      };
    }

    case 'CURRENT_RUN_RATE': {
      if (!score || score.currentRunRate === null) {
        return {
          answer: `Current run rate is not available yet because no legal deliveries have been bowled in this innings. ${tag}`,
          grounded: true,
        };
      }
      return {
        answer: `${score.battingTeamName}'s current run rate is ${score.currentRunRate.toFixed(2)} (${score.runs}/${score.wickets} in ${score.overs} overs). ${tag}`,
        grounded: true,
      };
    }

    case 'REQUIRED_RUN_RATE': {
      if (!score) return { answer: REFUSAL_MESSAGE, grounded: false };
      if (score.inningsNumber === 1 || score.targetRuns === null) {
        return {
          answer: `Required run rate is not available in the first innings because no target has been set yet. ${tag}`,
          grounded: true,
        };
      }
      if (score.runsRequired === 0) {
        return {
          answer: `The target of ${score.targetRuns} has already been reached. ${tag}`,
          grounded: true,
        };
      }
      if (score.requiredRunRate === null) {
        return {
          answer: `No legal deliveries remain in the innings to calculate required run rate. ${tag}`,
          grounded: true,
        };
      }
      return {
        answer: `Required run rate is ${score.requiredRunRate.toFixed(2)} — ${score.battingTeamName} need ${score.runsRequired} runs off ${score.remainingLegalBalls} legal balls to reach ${score.targetRuns}. ${tag}`,
        grounded: true,
      };
    }

    case 'RUNS_REQUIRED_TO_WIN': {
      if (!score) return { answer: REFUSAL_MESSAGE, grounded: false };
      if (score.inningsNumber === 1 || score.runsRequired === null || score.targetRuns === null) {
        return {
          answer: `This is the first innings, so there is no target to chase yet. ${tag}`,
          grounded: true,
        };
      }
      if (score.runsRequired === 0) {
        return {
          answer: `${score.battingTeamName} have already reached the target of ${score.targetRuns}. ${tag}`,
          grounded: true,
        };
      }
      return {
        answer: `${score.battingTeamName} need ${score.runsRequired} more runs off ${score.remainingLegalBalls} legal balls to reach ${score.targetRuns}. ${tag}`,
        grounded: true,
      };
    }

    case 'REMAINING_LEGAL_BALLS': {
      if (!score) return { answer: REFUSAL_MESSAGE, grounded: false };
      const maxBalls = score.maxOvers * 6;
      return {
        answer: `${score.remainingLegalBalls} legal balls remain out of ${maxBalls} in Innings ${score.inningsNumber} (${score.overs} overs bowled). ${tag}`,
        grounded: true,
      };
    }

    case 'TOP_SCORERS': {
      const leaders = reader.getTopScorers(3);
      if (leaders.length === 0) {
        return { answer: `No batting deliveries have been recorded in this innings yet. ${tag}`, grounded: true };
      }
      const topRuns = leaders[0]!.runs;
      const tied = leaders.filter((p) => p.runs === topRuns);
      if (tied.length > 1) {
        const names = tied.map((p) => `${p.name} (${p.runs} off ${p.ballsFaced})`).join(', ');
        return {
          answer: `Tied top scorers on ${topRuns} runs: ${names}. ${tag}`,
          grounded: true,
        };
      }
      const top = leaders[0]!;
      return {
        answer: `${top.name} is the top scorer with ${top.runs} runs off ${top.ballsFaced} balls (${top.fours} fours, ${top.sixes} sixes, SR ${top.strikeRate.toFixed(1)}). ${tag}`,
        grounded: true,
      };
    }

    case 'TOP_BOWLERS': {
      const leaders = reader.getTopBowlers(3);
      if (leaders.length === 0) {
        return { answer: `No bowling deliveries have been recorded in this innings yet. ${tag}`, grounded: true };
      }
      const topWkts = leaders[0]!.wickets;
      const tied = leaders.filter((p) => p.wickets === topWkts);
      if (tied.length > 1) {
        const names = tied.map((p) => `${p.name} (${p.wickets}/${p.runsConceded} in ${p.overs} ov)`).join(', ');
        return {
          answer:
            topWkts === 0
              ? `No bowler has taken a wicket yet. Current bowling figures: ${names}. ${tag}`
              : `Tied top wicket-takers on ${topWkts} wickets: ${names}. ${tag}`,
          grounded: true,
        };
      }
      const top = leaders[0]!;
      return {
        answer: `${top.name} leads the bowling with ${top.wickets} wicket(s) for ${top.runsConceded} runs in ${top.overs} overs (econ ${top.economy !== null ? top.economy.toFixed(2) : '—'}). ${tag}`,
        grounded: true,
      };
    }

    case 'PLAYER_BATTING_STATS': {
      if (!classified.playerName) return { answer: REFUSAL_MESSAGE, grounded: false };
      const res = reader.getPlayerBattingStats(classified.playerName);
      if (res.status === 'UNKNOWN') {
        return { answer: `I couldn't find "${classified.playerName}" in this match's squads. ${tag}`, grounded: false };
      }
      if (res.status === 'AMBIGUOUS') {
        return { answer: `Multiple players matched: ${res.matches.join(', ')}. Please specify the full name.`, grounded: false };
      }
      if (res.status === 'NOT_BATTED') {
        return { answer: `${res.name} has not batted in this innings yet. ${tag}`, grounded: true };
      }
      const s = res.stat;
      return {
        answer: `${s.name}: ${s.runs} runs off ${s.ballsFaced} balls (${s.fours} fours, ${s.sixes} sixes, SR ${s.strikeRate.toFixed(1)}, ${s.isOut ? 'out' : 'not out'}). ${tag}`,
        grounded: true,
      };
    }

    case 'PLAYER_BOWLING_STATS': {
      if (!classified.playerName) return { answer: REFUSAL_MESSAGE, grounded: false };
      const res = reader.getPlayerBowlingStats(classified.playerName);
      if (res.status === 'UNKNOWN') {
        return { answer: `I couldn't find "${classified.playerName}" in this match's squads. ${tag}`, grounded: false };
      }
      if (res.status === 'AMBIGUOUS') {
        return { answer: `Multiple players matched: ${res.matches.join(', ')}. Please specify the full name.`, grounded: false };
      }
      if (res.status === 'NOT_BOWLED') {
        return { answer: `${res.name} has not bowled in this innings yet. ${tag}`, grounded: true };
      }
      const s = res.stat;
      return {
        answer: `${s.name}: ${s.wickets}/${s.runsConceded} in ${s.overs} overs (${s.maidens} maidens, econ ${s.economy !== null ? s.economy.toFixed(2) : '—'}). ${tag}`,
        grounded: true,
      };
    }

    case 'LAST_OVER_SUMMARY': {
      const over = reader.getLastOverSummary();
      if (!over) {
        return { answer: `No overs have been bowled in this innings yet. ${tag}`, grounded: true };
      }
      const statusLabel = over.isComplete ? 'completed' : 'in progress';
      return {
        answer: `Over ${over.overNumber} (${statusLabel}): ${over.totalRuns} runs, ${over.wickets} wicket(s). Sequence: ${over.deliveries.join(', ')}. ${tag}`,
        grounded: true,
      };
    }

    case 'RECENT_DELIVERIES': {
      const recent = reader.getRecentDeliveries(5);
      if (recent.length === 0) {
        return { answer: `No deliveries have been bowled in this innings yet. ${tag}`, grounded: true };
      }
      const summary = recent.map((d) => `${d.eventCode} (Seq #${d.seq})`).join(', ');
      return {
        answer: `Last ${recent.length} deliveries: ${summary}. Latest: ${recent[recent.length - 1]!.description} ${tag}`,
        grounded: true,
      };
    }

    case 'MATCH_RESULT': {
      const cycle = reader.getMatchResult();
      if (cycle.status === 'COMPLETED' && cycle.resultSummary) {
        return { answer: `Cycle #${cycle.cycleNumber} result: ${cycle.resultSummary}.`, grounded: true };
      }
      return {
        answer: score
          ? `Cycle #${cycle.cycleNumber} is still live (${score.battingTeamName} ${score.runs}/${score.wickets} in ${score.overs} overs).`
          : `Cycle #${cycle.cycleNumber} is currently live.`,
        grounded: true,
      };
    }

    case 'PREVIOUS_MATCH_RESULT': {
      const prev = reader.getPreviousMatchResult();
      if (!prev || !prev.resultSummary) {
        return { answer: 'No previous match cycle has completed yet.', grounded: true };
      }
      return {
        answer: `Previous match (Cycle #${prev.cycleNumber}): ${prev.resultSummary}.`,
        grounded: true,
      };
    }
  }
}
