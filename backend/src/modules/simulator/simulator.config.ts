export const DEMO_MATCH_ID = 'demo';
export const DEMO_MATCH_TITLE = 'IND vs AUS — Simulated T20';
export const DEMO_MAX_OVERS = 20;
export const SMALLINT_MAX = 32_767;
export const DEFAULT_TX_TIMEOUT_MS = 5_000;
export const DEFAULT_TX_MAX_WAIT_MS = 3_000;

/**
 * T20 delivery probability weights (ordinary deliveries ~86%, extras ~8%, wickets ~6%).
 * Used by simulator.generator.ts with standard randomness (or injected seeded PRNG in tests).
 */
export const DELIVERY_WEIGHTS = Object.freeze({
  dot: 0.28,
  single: 0.30,
  double: 0.08,
  triple: 0.01,
  four: 0.12,
  six: 0.07,
  wide: 0.03,
  noBall: 0.02,
  bye: 0.015,
  legBye: 0.015,
  wicket: 0.06,
});

export interface SeedPlayerDef {
  readonly name: string;
  readonly role: 'BATTER' | 'BOWLER' | 'ALL_ROUNDER' | 'WK';
  readonly battingOrder: number;
  readonly canBowl: boolean;
}

export interface SeedTeamDef {
  readonly code: string;
  readonly name: string;
  readonly shortName: string;
  readonly players: readonly SeedPlayerDef[];
}

export const SIMULATED_TEAMS: readonly SeedTeamDef[] = Object.freeze([
  {
    code: 'IND',
    name: 'India (Simulated)',
    shortName: 'IND',
    players: [
      { name: 'R. Sharma', role: 'BATTER', battingOrder: 1, canBowl: false },
      { name: 'Y. Jaiswal', role: 'BATTER', battingOrder: 2, canBowl: false },
      { name: 'V. Kohli', role: 'BATTER', battingOrder: 3, canBowl: false },
      { name: 'S. Yadav', role: 'BATTER', battingOrder: 4, canBowl: false },
      { name: 'R. Pant', role: 'WK', battingOrder: 5, canBowl: false },
      { name: 'H. Pandya', role: 'ALL_ROUNDER', battingOrder: 6, canBowl: true },
      { name: 'R. Jadeja', role: 'ALL_ROUNDER', battingOrder: 7, canBowl: true },
      { name: 'A. Patel', role: 'ALL_ROUNDER', battingOrder: 8, canBowl: true },
      { name: 'K. Yadav', role: 'BOWLER', battingOrder: 9, canBowl: true },
      { name: 'J. Bumrah', role: 'BOWLER', battingOrder: 10, canBowl: true },
      { name: 'A. Singh', role: 'BOWLER', battingOrder: 11, canBowl: true },
    ],
  },
  {
    code: 'AUS',
    name: 'Australia (Simulated)',
    shortName: 'AUS',
    players: [
      { name: 'T. Head', role: 'BATTER', battingOrder: 1, canBowl: false },
      { name: 'M. Marsh', role: 'ALL_ROUNDER', battingOrder: 2, canBowl: true },
      { name: 'S. Smith', role: 'BATTER', battingOrder: 3, canBowl: false },
      { name: 'G. Maxwell', role: 'ALL_ROUNDER', battingOrder: 4, canBowl: true },
      { name: 'M. Stoinis', role: 'ALL_ROUNDER', battingOrder: 5, canBowl: true },
      { name: 'J. Inglis', role: 'WK', battingOrder: 6, canBowl: false },
      { name: 'T. David', role: 'BATTER', battingOrder: 7, canBowl: false },
      { name: 'P. Cummins', role: 'BOWLER', battingOrder: 8, canBowl: true },
      { name: 'M. Starc', role: 'BOWLER', battingOrder: 9, canBowl: true },
      { name: 'A. Zampa', role: 'BOWLER', battingOrder: 10, canBowl: true },
      { name: 'J. Hazlewood', role: 'BOWLER', battingOrder: 11, canBowl: true },
    ],
  },
]);
