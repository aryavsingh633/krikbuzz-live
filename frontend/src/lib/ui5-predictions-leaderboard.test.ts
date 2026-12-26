import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import {
  PREDICTION_BUCKETS,
  type LeaderboardEntry,
  type PredictionRecord,
} from '../api/predictions';
import {
  canRenderDistinctPodium,
  classifyPredictionOutcome,
  computeLeaderboardAccuracy,
  computeLoadedPredictionStats,
  filterPredictionHistory,
  getNextBucket,
  getPredictionOutcomeLabel,
} from './prediction-ui';

const mockAuth = vi.hoisted(() => ({
  token: null as string | null,
  user: null as { id: string; name: string; email: string; role: 'FAN' | 'ADMIN' } | null,
  isAuthenticated: false,
  isInitializing: false,
  login: vi.fn(),
  signup: vi.fn(),
  logout: vi.fn(),
  refreshUser: vi.fn(),
}));

vi.mock('../context/AuthContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../context/AuthContext')>();
  return {
    ...actual,
    useAuth: () => mockAuth,
  };
});

import { LeaderboardPanel } from '../components/LeaderboardPanel';
import { PredictionPanel } from '../components/PredictionPanel';

function makePrediction(overrides: Partial<PredictionRecord> = {}): PredictionRecord {
  return {
    id: 'pred-1',
    matchId: 'demo',
    cycleNumber: 5,
    innings: 1,
    over: 4,
    bucket: '6-10',
    actualBucket: null,
    actualRuns: null,
    status: 'PENDING',
    pointsAwarded: null,
    createdAt: '2026-12-25T14:00:00.000Z',
    settledAt: null,
    ...overrides,
  };
}

function makeLeader(overrides: Partial<LeaderboardEntry> = {}): LeaderboardEntry {
  return {
    rank: 1,
    userId: 'u1',
    name: 'Asha Rao',
    points: 30,
    exactHits: 3,
    adjacentHits: 0,
    settledPredictions: 4,
    ...overrides,
  };
}

describe('Phase UI-5 — Prediction outcome, stats & keyboard helpers', () => {
  it('preserves exact competition bucket values and scoring rules (10 / 3 / 0)', () => {
    expect(PREDICTION_BUCKETS).toEqual(['0-5', '6-10', '11+']);

    expect(classifyPredictionOutcome(makePrediction({ status: 'PENDING' }))).toBe('pending');
    expect(classifyPredictionOutcome(makePrediction({ status: 'VOIDED', pointsAwarded: 0 }))).toBe('voided');
    expect(classifyPredictionOutcome(makePrediction({ status: 'SETTLED', pointsAwarded: 10 }))).toBe('correct');
    expect(classifyPredictionOutcome(makePrediction({ status: 'SETTLED', pointsAwarded: 3 }))).toBe('adjacent');
    expect(classifyPredictionOutcome(makePrediction({ status: 'SETTLED', pointsAwarded: 0 }))).toBe('incorrect');

    expect(getPredictionOutcomeLabel('correct', 10)).toBe('Correct (+10 pts)');
    expect(getPredictionOutcomeLabel('adjacent', 3)).toBe('Adjacent (+3 pts)');
    expect(getPredictionOutcomeLabel('incorrect', 0)).toBe('Incorrect (0 pts)');
    expect(getPredictionOutcomeLabel('voided', 0)).toBe('Voided (0 pts)');
    expect(getPredictionOutcomeLabel('pending', null)).toBe('Locked / Pending');
  });

  it('excludes pending and voided predictions from accuracy denominator and handles zero settled', () => {
    const emptyStats = computeLoadedPredictionStats([
      makePrediction({ id: 'p1', status: 'PENDING' }),
      makePrediction({ id: 'p2', status: 'VOIDED', pointsAwarded: 0 }),
    ]);
    expect(emptyStats.settled).toBe(0);
    expect(emptyStats.accuracyPct).toBe(null);

    const mixed: PredictionRecord[] = [
      makePrediction({ id: '1', status: 'SETTLED', pointsAwarded: 10 }),
      makePrediction({ id: '2', status: 'SETTLED', pointsAwarded: 3 }),
      makePrediction({ id: '3', status: 'SETTLED', pointsAwarded: 0 }),
      makePrediction({ id: '4', status: 'SETTLED', pointsAwarded: 10 }),
      makePrediction({ id: '5', status: 'PENDING', pointsAwarded: null }),
      makePrediction({ id: '6', status: 'VOIDED', pointsAwarded: 0 }),
    ];
    const stats = computeLoadedPredictionStats(mixed);
    expect(stats).toEqual({
      totalLoaded: 6,
      pending: 1,
      settled: 4,
      correct: 2,
      adjacent: 1,
      incorrect: 1,
      voided: 1,
      pointsLoaded: 23,
      accuracyPct: 50,
    });

    expect(filterPredictionHistory(mixed, 'all')).toHaveLength(6);
    expect(filterPredictionHistory(mixed, 'correct')).toHaveLength(2);
    expect(filterPredictionHistory(mixed, 'adjacent')).toHaveLength(1);
    expect(filterPredictionHistory(mixed, 'incorrect')).toHaveLength(1);
    expect(filterPredictionHistory(mixed, 'pending')).toHaveLength(1);
    expect(filterPredictionHistory(mixed, 'voided')).toHaveLength(1);
  });

  it('handles keyboard bucket cycling safely', () => {
    expect(getNextBucket(null, PREDICTION_BUCKETS, 'ArrowRight')).toBe('0-5');
    expect(getNextBucket('0-5', PREDICTION_BUCKETS, 'ArrowRight')).toBe('6-10');
    expect(getNextBucket('11+', PREDICTION_BUCKETS, 'ArrowRight')).toBe('0-5');
    expect(getNextBucket('0-5', PREDICTION_BUCKETS, 'ArrowLeft')).toBe('11+');
    expect(getNextBucket('6-10', PREDICTION_BUCKETS, 'Enter')).toBe(null);
  });
});

describe('Phase UI-5 — Leaderboard podium, tie safety & accuracy', () => {
  it('detects tied ranks so podium never disguises ties as unique 1-2-3 positions', () => {
    expect(canRenderDistinctPodium([])).toBe(false);
    expect(canRenderDistinctPodium([makeLeader({ rank: 1, userId: 'u1' })])).toBe(true);
    expect(
      canRenderDistinctPodium([
        makeLeader({ rank: 1, userId: 'u1' }),
        makeLeader({ rank: 2, userId: 'u2' }),
      ]),
    ).toBe(true);
    expect(
      canRenderDistinctPodium([
        makeLeader({ rank: 1, userId: 'u1' }),
        makeLeader({ rank: 2, userId: 'u2' }),
        makeLeader({ rank: 3, userId: 'u3' }),
      ]),
    ).toBe(true);
    // Two users tied for 1st
    expect(
      canRenderDistinctPodium([
        makeLeader({ rank: 1, userId: 'u1' }),
        makeLeader({ rank: 1, userId: 'u2' }),
        makeLeader({ rank: 3, userId: 'u3' }),
      ]),
    ).toBe(false);
    // 4th entry tied with 3rd podium slot
    expect(
      canRenderDistinctPodium([
        makeLeader({ rank: 1, userId: 'u1' }),
        makeLeader({ rank: 2, userId: 'u2' }),
        makeLeader({ rank: 3, userId: 'u3' }),
        makeLeader({ rank: 3, userId: 'u4' }),
      ]),
    ).toBe(false);
  });

  it('computes leaderboard accuracy safely with zero denominator', () => {
    expect(computeLeaderboardAccuracy(makeLeader({ exactHits: 0, settledPredictions: 0 }))).toBe(null);
    expect(computeLeaderboardAccuracy(makeLeader({ exactHits: 3, settledPredictions: 4 }))).toBe(75);
  });
});

describe('Phase UI-5 — Panel SSR contracts', () => {
  it('renders unauthenticated PredictionPanel with sign-in/signup CTAs and no gambling copy', () => {
    mockAuth.isAuthenticated = false;
    mockAuth.token = null;
    mockAuth.user = null;

    const html = renderToStaticMarkup(
      createElement(MemoryRouter, {
        children: createElement(PredictionPanel, {
          matchId: 'demo',
          cycleNumber: 5,
          refreshVersion: 0,
        }),
      }),
    );
    expect(html).toContain('Over Predictions');
    expect(html).toContain('Sign in to make over predictions');
    expect(html).toContain('href="/login"');
    expect(html).toContain('href="/signup"');
    expect(html).not.toContain('role="radiogroup"');
    expect(html).not.toMatch(/betting|odds|wager|jackpot|countdown/i);
  });

  it('renders authenticated PredictionPanel loading state cleanly without fabricated stats', () => {
    mockAuth.isAuthenticated = true;
    mockAuth.token = 'tok';
    mockAuth.user = { id: 'u1', name: 'Asha Rao', email: 'asha@test.dev', role: 'FAN' };

    const html = renderToStaticMarkup(
      createElement(MemoryRouter, {
        children: createElement(PredictionPanel, {
          matchId: 'demo',
          cycleNumber: 5,
          refreshVersion: 0,
        }),
      }),
    );
    expect(html).toContain('Over Predictions');
    expect(html).toContain('10 pts');
    expect(html).toContain('3 pts');
    expect(html).toContain('0 pts');
  });

  it('renders LeaderboardPanel with accessible scope tabs and loading skeleton', () => {
    const html = renderToStaticMarkup(
      createElement(MemoryRouter, {
        children: createElement(LeaderboardPanel, {
          matchId: 'demo',
          refreshVersion: 0,
        }),
      }),
    );
    expect(html).toContain('Leaderboard');
    expect(html).toContain('All cycles');
    expect(html).toContain('Current cycle');
    expect(html).toContain('aria-label="Leaderboard scope"');
    expect(html).toContain('aria-busy="true"');
  });
});
