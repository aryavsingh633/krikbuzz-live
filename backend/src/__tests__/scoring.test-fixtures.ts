import type { TeamRoster } from '../modules/scoring/index.js';

export const TEAM_IND: TeamRoster = {
  id: 'team-ind',
  code: 'IND',
  name: 'India',
  shortName: 'IND',
  players: [
    { id: 'ind-1', name: 'R. Sharma', role: 'BATTER', battingOrder: 1, canBowl: false },
    { id: 'ind-2', name: 'Y. Jaiswal', role: 'BATTER', battingOrder: 2, canBowl: false },
    { id: 'ind-3', name: 'V. Kohli', role: 'BATTER', battingOrder: 3, canBowl: false },
    { id: 'ind-4', name: 'S. Yadav', role: 'BATTER', battingOrder: 4, canBowl: false },
    { id: 'ind-5', name: 'R. Pant', role: 'WK', battingOrder: 5, canBowl: false },
    { id: 'ind-6', name: 'H. Pandya', role: 'ALL_ROUNDER', battingOrder: 6, canBowl: true },
    { id: 'ind-7', name: 'R. Jadeja', role: 'ALL_ROUNDER', battingOrder: 7, canBowl: true },
    { id: 'ind-8', name: 'A. Patel', role: 'ALL_ROUNDER', battingOrder: 8, canBowl: true },
    { id: 'ind-9', name: 'K. Yadav', role: 'BOWLER', battingOrder: 9, canBowl: true },
    { id: 'ind-10', name: 'J. Bumrah', role: 'BOWLER', battingOrder: 10, canBowl: true },
    { id: 'ind-11', name: 'A. Singh', role: 'BOWLER', battingOrder: 11, canBowl: true },
  ],
};

export const TEAM_AUS: TeamRoster = {
  id: 'team-aus',
  code: 'AUS',
  name: 'Australia',
  shortName: 'AUS',
  players: [
    { id: 'aus-1', name: 'T. Head', role: 'BATTER', battingOrder: 1, canBowl: false },
    { id: 'aus-2', name: 'M. Marsh', role: 'ALL_ROUNDER', battingOrder: 2, canBowl: true },
    { id: 'aus-3', name: 'S. Smith', role: 'BATTER', battingOrder: 3, canBowl: false },
    { id: 'aus-4', name: 'G. Maxwell', role: 'ALL_ROUNDER', battingOrder: 4, canBowl: true },
    { id: 'aus-5', name: 'M. Stoinis', role: 'ALL_ROUNDER', battingOrder: 5, canBowl: true },
    { id: 'aus-6', name: 'J. Inglis', role: 'WK', battingOrder: 6, canBowl: false },
    { id: 'aus-7', name: 'T. David', role: 'BATTER', battingOrder: 7, canBowl: false },
    { id: 'aus-8', name: 'P. Cummins', role: 'BOWLER', battingOrder: 8, canBowl: true },
    { id: 'aus-9', name: 'M. Starc', role: 'BOWLER', battingOrder: 9, canBowl: true },
    { id: 'aus-10', name: 'A. Zampa', role: 'BOWLER', battingOrder: 10, canBowl: true },
    { id: 'aus-11', name: 'J. Hazlewood', role: 'BOWLER', battingOrder: 11, canBowl: true },
  ],
};
