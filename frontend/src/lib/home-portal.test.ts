import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AiInsightsSection,
  getNextPredictionWindowLabel,
  pickTopBatter,
  pickTopBowler,
  RecentResultsSection,
  TopPredictorsSection,
} from '../components/HomeSections';
import {
  getPwaInstallSnapshot,
  initPwaInstallStore,
  resetPwaInstallStoreForTests,
} from './pwa-install';
import type { InningsSummaryApiResponse, MatchAnalyticsDto, MatchScorecard, MatchSummary } from '../types/realtime';

const SRC_DIR = path.resolve(__dirname, '..');

function makeScorecard(): MatchScorecard {
  return {
    matchId: 'demo',
    title: 'India vs Australia',
    isSimulated: true,
    cycleNumber: 4,
    cycleStatus: 'LIVE',
    maxOvers: 20,
    lastSeq: 50,
    resultSummary: null,
    innings: [
      {
        inningsNumber: 1,
        status: 'LIVE',
        battingTeam: { code: 'IND', name: 'India' },
        bowlingTeam: { code: 'AUS', name: 'Australia' },
        runs: 92,
        wickets: 2,
        overs: '10.0',
        legalBalls: 60,
        remainingLegalBalls: 60,
        runRate: 9.2,
        target: null,
        runsRequired: null,
        requiredRunRate: null,
        extras: { total: 4, wides: 2, noBalls: 1, byes: 1, legByes: 0 },
        batting: [
          { playerId: 'p1', name: 'V. Kohli', battingOrder: 1, runs: 44, balls: 30, fours: 5, sixes: 1, strikeRate: 146.7, isOut: false, dismissal: 'not out' },
          { playerId: 'p2', name: 'R. Sharma', battingOrder: 2, runs: 44, balls: 24, fours: 4, sixes: 3, strikeRate: 183.3, isOut: true, dismissal: 'b M. Starc' },
        ],
        bowling: [
          { playerId: 'b1', name: 'M. Starc', overs: '3.0', legalBalls: 18, maidens: 0, runsConceded: 24, wickets: 1, economy: 8.0 },
          { playerId: 'b2', name: 'P. Cummins', overs: '2.0', legalBalls: 12, maidens: 0, runsConceded: 18, wickets: 1, economy: 9.0 },
        ],
        fallOfWickets: [],
      },
    ],
  };
}

describe('Homepage portal pure selectors', () => {
  it('picks leading batter by runs desc, balls asc tie-break', () => {
    const top = pickTopBatter(makeScorecard());
    expect(top?.batter.name).toBe('R. Sharma');
    expect(top?.batter.runs).toBe(44);
    expect(pickTopBatter(null)).toBeNull();
  });

  it('picks leading bowler by wickets desc, runsConceded asc tie-break', () => {
    const top = pickTopBowler(makeScorecard());
    expect(top?.bowler.name).toBe('P. Cummins');
    expect(top?.bowler.wickets).toBe(1);
    expect(top?.bowler.runsConceded).toBe(18);
    expect(pickTopBowler(null)).toBeNull();
  });

  it('computes honest next prediction over window without inventing lock state', () => {
    const baseMatch: MatchSummary = {
      id: 'demo',
      title: 'IND vs AUS',
      isSimulated: true,
      status: 'LIVE',
      lastSeq: 30,
      cycleNumber: 2,
      maxOvers: 20,
      resultSummary: null,
      teamA: { code: 'IND', name: 'India' },
      teamB: { code: 'AUS', name: 'Australia' },
      currentInnings: {
        inningsNumber: 1,
        battingTeam: 'IND',
        bowlingTeam: 'AUS',
        runs: 40,
        wickets: 1,
        overs: '5.0',
        legalBalls: 30,
        remainingLegalBalls: 90,
        runRate: 8,
        target: null,
        runsRequired: null,
        requiredRunRate: null,
        isFreeHit: false,
      },
    };
    expect(getNextPredictionWindowLabel(baseMatch).headline).toBe('Upcoming: Innings 1, Over 7');
    expect(getNextPredictionWindowLabel({ ...baseMatch, status: 'COMPLETED' }).headline).toBe('Next match cycle');
    expect(getNextPredictionWindowLabel(null).headline).toBe('Next over predictions');
  });
});

describe('Homepage portal sections & scroll reveal safety', () => {
  afterEach(() => {
    resetPwaInstallStoreForTests();
    vi.unstubAllGlobals();
  });

  it('caps TopPredictorsSection strictly at 3 actual leaderboard entries', () => {
    const html = renderToStaticMarkup(
      createElement(MemoryRouter, {
        children: createElement(TopPredictorsSection, {
          matchId: 'demo',
          onVisible: () => undefined,
          state: {
            status: 'loaded',
            error: null,
            data: [
              { rank: 1, userId: 'u1', name: 'One', points: 40, exactHits: 4, adjacentHits: 0, settledPredictions: 4 },
              { rank: 2, userId: 'u2', name: 'Two', points: 30, exactHits: 3, adjacentHits: 0, settledPredictions: 3 },
              { rank: 3, userId: 'u3', name: 'Three', points: 20, exactHits: 2, adjacentHits: 0, settledPredictions: 3 },
              { rank: 4, userId: 'u4', name: 'FourShouldHide', points: 10, exactHits: 1, adjacentHits: 0, settledPredictions: 3 },
            ],
          },
        }),
      }),
    );
    expect(html).toContain('One');
    expect(html).toContain('Two');
    expect(html).toContain('Three');
    expect(html).not.toContain('FourShouldHide');
  });

  it('renders persisted AI innings summary highlights with zero AI quota calls', () => {
    const mockSummaryResp: InningsSummaryApiResponse = {
      matchId: 'demo',
      cycleNumber: 2,
      cycleStatus: 'LIVE',
      summaries: [
        {
          inningsNumber: 1,
          inningsId: 'inn-1',
          inningsStatus: 'COMPLETED',
          status: 'COMPLETED',
          attempts: 1,
          maxAttempts: 3,
          errorCode: null,
          summary: {
            id: 'sum-1',
            matchId: 'demo',
            matchCycleId: 'cyc-2',
            cycleNumber: 2,
            inningsId: 'inn-1',
            inningsNumber: 1,
            terminalSeq: 120,
            provider: 'groq',
            model: 'mock',
            generatedAt: '2026-12-26T12:00:00.000Z',
            highlights: [
              { factId: 'f1', category: 'TEAM', title: 'Strong Finish', description: 'India posted 180/6.', factLine: '180/6 (20.0 ov)' },
              { factId: 'f2', category: 'BAT', title: 'Top Knock', description: 'Kohli scored 72.', factLine: '72 (48)' },
              { factId: 'f3', category: 'BOWL', title: 'Strike Bowler', description: 'Starc took 3/28.', factLine: '3/28 (4.0)' },
            ],
            snapshot: {
              matchId: 'demo',
              cycleNumber: 2,
              inningsNumber: 1,
              battingTeam: { code: 'IND', name: 'India' },
              bowlingTeam: { code: 'AUS', name: 'Australia' },
              totalRuns: 180,
              wickets: 6,
              legalBalls: 120,
              maxOvers: 20,
              overs: '20.0',
              runRate: 9,
              targetRuns: null,
              chaseOutcome: null,
              marginText: null,
              completionReason: 'OVERS_COMPLETED',
              terminalSeq: 120,
            },
          },
        },
      ],
    };

    const html = renderToStaticMarkup(
      createElement(MemoryRouter, {
        children: createElement(AiInsightsSection, {
          matchId: 'demo',
          onVisible: () => undefined,
          state: { status: 'loaded', error: null, data: mockSummaryResp },
        }),
      }),
    );
    expect(html).toContain('Strong Finish');
    expect(html).toContain('India posted 180/6.');
    expect(html).toContain('Suggested Questions');
  });

  it('filters RecentResultsSection strictly to completed cycles', () => {
    const mockAnalytics = {
      availableCycles: [
        { cycleNumber: 3, status: 'LIVE', resultSummary: null },
        { cycleNumber: 2, status: 'COMPLETED', resultSummary: 'India won by 12 runs' },
        { cycleNumber: 1, status: 'COMPLETED', resultSummary: 'Australia won by 4 wickets' },
      ],
    } as MatchAnalyticsDto;

    const html = renderToStaticMarkup(
      createElement(MemoryRouter, {
        children: createElement(RecentResultsSection, {
          matchId: 'demo',
          analyticsState: { status: 'loaded', error: null, data: mockAnalytics },
        }),
      }),
    );
    expect(html).toContain('Cycle #2');
    expect(html).toContain('India won by 12 runs');
    expect(html).toContain('Cycle #1');
    expect(html).not.toContain('Cycle #3');
  });

  it('hides InstallAppBanner in standalone mode and preserves scroll-reveal reduced-motion CSS', () => {
    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      matchMedia: vi.fn((q: string) => ({
        matches: q.includes('standalone'),
        media: q,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
      navigator: { standalone: false },
    });
    initPwaInstallStore();

    // Note: SSR renderToStaticMarkup always reads getServerPwaInstallSnapshot() for hydration safety;
    // verify the live client store flips installed=true and InstallAppBanner gates on `if (installed) return null`.
    expect(getPwaInstallSnapshot().installed).toBe(true);
    const sectionsSrc = readFileSync(path.join(SRC_DIR, 'components/HomeSections.tsx'), 'utf8');
    expect(sectionsSrc).toMatch(/export function InstallAppBanner[\s\S]*?if \(installed\) return null;/);

    const homeSrc = readFileSync(path.join(SRC_DIR, 'pages/HomePage.tsx'), 'utf8');
    expect(homeSrc).toContain('useHomeMatchesStream');
    expect(homeSrc).not.toContain('useMatchStream(');
    expect(homeSrc).not.toContain('askMatchRequest');
    expect(homeSrc).not.toContain('HTTP API Health');

    const css = readFileSync(path.join(SRC_DIR, 'index.css'), 'utf8');
    expect(css).toContain('.kb-reveal');
    expect(css).toContain('.kb-stagger');
    expect(css).toContain('opacity: 1 !important');
  });
});
