export type ConnectionStatus = 'connecting' | 'live' | 'reconnecting' | 'offline' | 'error';

export interface MatchSummary {
  id: string;
  title: string;
  isSimulated: boolean;
  status: 'LIVE' | 'COMPLETED';
  lastSeq: number;
  cycleNumber: number;
  maxOvers: number;
  teamA: { code: string; name: string };
  teamB: { code: string; name: string };
  currentInnings: {
    inningsNumber: number;
    battingTeam: string;
    bowlingTeam: string;
    runs: number;
    wickets: number;
    overs: string;
    legalBalls: number;
    runRate: number | null;
    target: number | null;
    requiredRunRate: number | null;
    isFreeHit: boolean;
  } | null;
}

export interface BallEvent {
  type: 'ball';
  seq: number;
  matchId: string;
  cycleNumber: number;
  innings: number;
  over: number;
  ballInOver: number;
  deliveryIndexInOver: number;
  isLegal: boolean;
  battingRuns: number;
  extraType: 'NONE' | 'WIDE' | 'NO_BALL' | 'BYE' | 'LEG_BYE';
  extraRuns: number;
  wideRuns: number;
  noBallRuns: number;
  byeRuns: number;
  legByeRuns: number;
  totalRuns: number;
  isBoundary: boolean;
  completedRuns: number;
  isWicket: boolean;
  wicketType: string | null;
  batter: string;
  nonStriker: string;
  bowler: string;
  dismissedPlayer: string | null;
  eventCode: string;
  description: string;
  commentary: string | null;
  score: {
    runs: number;
    wickets: number;
    overs: string;
    legalBalls: number;
    runRate: number | null;
  };
  createdAt: string;
}

export interface ConnectedEvent {
  type: 'connected';
  matchId: string;
  latestSeq: number;
  replayFrom: number | null;
}

export interface WsErrorEvent {
  type: 'error';
  code: string;
  message: string;
}

export interface LeaderboardUpdatedEvent {
  type: 'leaderboard.updated';
  matchId: string;
  cycleNumber: number;
  innings: number;
  over: number;
  status: 'COMPLETED' | 'VOIDED';
  settledThroughSeq: number;
}

export interface ChatMessageDto {
  id: string;
  matchId: string;
  authorName: string;
  text: string;
  createdAt: string;
}

export interface ChatStreamEvent {
  type: 'chat';
  matchId: string;
  message: {
    id: string;
    authorName: string;
    text: string;
    createdAt: string;
  };
}

export interface CommentaryStreamEvent {
  type: 'commentary';
  matchId: string;
  ballSeq: number;
  text: string;
  model?: string;
  createdAt?: string;
}

export type ServerStreamEvent =
  | BallEvent
  | ConnectedEvent
  | WsErrorEvent
  | LeaderboardUpdatedEvent
  | ChatStreamEvent
  | CommentaryStreamEvent;
