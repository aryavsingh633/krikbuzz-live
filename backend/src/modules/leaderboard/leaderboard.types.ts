export type LeaderboardScope = 'all' | 'cycle';

export interface LeaderboardEntryDto {
  rank: number;
  userId: string;
  name: string;
  points: number;
  exactHits: number;
  adjacentHits: number;
  settledPredictions: number;
}

export interface LeaderboardResponseDto {
  matchId: string;
  scope: LeaderboardScope;
  cycleNumber: number | null;
  total: number;
  leaderboard: LeaderboardEntryDto[];
}
