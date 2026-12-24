import { formatOvers } from '../scoring/index.js';
import type { WicketPushPayload } from './push.types.js';

export interface BuildWicketPayloadInput {
  readonly matchId: string;
  readonly cycleNumber: number;
  readonly seq: number;
  readonly battingTeamCode: string;
  readonly dismissedBatterName: string;
  readonly wicketType: string;
  readonly scoreRunsAfter: number;
  readonly wicketsAfter: number;
  readonly legalBallsAfter: number;
  readonly timestampIso: string;
}

function formatWicketLabel(wicketType: string): string {
  switch (wicketType) {
    case 'BOWLED':
      return 'bowled';
    case 'CAUGHT':
      return 'caught';
    case 'LBW':
      return 'lbw';
    case 'RUN_OUT':
      return 'run out';
    case 'STUMPED':
      return 'stumped';
    case 'HIT_WICKET':
      return 'hit wicket';
    default:
      return 'out';
  }
}

/**
 * Builds a compact, deterministic wicket alert payload strictly from persisted match data.
 * ZERO AI calls, ZERO private user data, and a stable tag suppressing visible duplicates.
 */
export function buildWicketNotificationPayload(
  input: BuildWicketPayloadInput,
): WicketPushPayload {
  const overs = formatOvers(input.legalBallsAfter);
  const dismissalLabel = formatWicketLabel(input.wicketType);
  const safeMatchId = encodeURIComponent(input.matchId);
  return {
    title: `WICKET! ${input.battingTeamCode} ${input.scoreRunsAfter}/${input.wicketsAfter}`,
    body: `${input.dismissedBatterName} (${dismissalLabel}) — ${overs} ov · Cycle #${input.cycleNumber}`,
    matchId: input.matchId,
    cycleNumber: input.cycleNumber,
    seq: input.seq,
    battingTeam: input.battingTeamCode,
    dismissedBatter: input.dismissedBatterName,
    dismissalType: input.wicketType,
    scoreRuns: input.scoreRunsAfter,
    wickets: input.wicketsAfter,
    overs,
    url: `/matches/${safeMatchId}`,
    tag: `wicket:${input.matchId}:c${input.cycleNumber}:s${input.seq}`,
    timestamp: input.timestampIso,
  };
}
