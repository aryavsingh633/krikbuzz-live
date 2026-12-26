import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import type { BallEvent, MatchSummary } from '../types/realtime';

vi.mock('../context/AuthContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../context/AuthContext')>();
  return {
    ...actual,
    useAuth: () => ({
      token: null,
      user: null,
      isAuthenticated: false,
      isInitializing: false,
      login: vi.fn(),
      signup: vi.fn(),
      logout: vi.fn(),
      refreshUser: vi.fn(),
    }),
  };
});

import { MatchSidebar } from '../components/MatchSidebar';
import { MobileStickyScoreboard } from '../components/MobileStickyScoreboard';
import { ScoreboardHeader } from '../components/ScoreboardHeader';
import { TeamBadge } from '../components/TeamBadge';
import { LoginPage } from '../pages/LoginPage';
import {
  calculateChaseProgress,
  formatInningsEndState,
  getRecentCycleInningsBalls,
  parseMatchTabId,
} from './match-ui';

const FRONTEND_DIR = path.resolve(__dirname, '../..');
const FLAGS_DIR = path.join(FRONTEND_DIR, 'src/assets/flags');

function makeBall(overrides: Partial<BallEvent> = {}): BallEvent {
  return {
    type: 'ball',
    seq: 100,
    matchId: 'demo',
    cycleNumber: 4,
    innings: 2,
    over: 18,
    ballInOver: 2,
    deliveryIndexInOver: 2,
    isLegal: true,
    battingRuns: 1,
    extraType: 'NONE',
    extraRuns: 0,
    wideRuns: 0,
    noBallRuns: 0,
    byeRuns: 0,
    legByeRuns: 0,
    totalRuns: 1,
    isBoundary: false,
    completedRuns: 1,
    isWicket: false,
    wicketType: null,
    batter: 'G. Maxwell',
    nonStriker: 'M. Stoinis',
    bowler: 'J. Bumrah',
    dismissedPlayer: null,
    eventCode: '1',
    description: 'Single to deep square leg',
    commentary: null,
    score: { runs: 140, wickets: 4, overs: '17.2', legalBalls: 104, runRate: 8.08 },
    createdAt: '2026-12-25T13:00:00.000Z',
    ...overrides,
  };
}

function makeMatch(overrides: Partial<MatchSummary> = {}): MatchSummary {
  return {
    id: 'demo',
    title: 'India vs Australia (Simulated T20)',
    isSimulated: true,
    status: 'LIVE',
    lastSeq: 100,
    cycleNumber: 4,
    maxOvers: 20,
    resultSummary: null,
    teamA: { code: 'IND', name: 'India' },
    teamB: { code: 'AUS', name: 'Australia' },
    currentInnings: {
      inningsNumber: 1,
      battingTeam: 'IND',
      bowlingTeam: 'AUS',
      runs: 140,
      wickets: 4,
      overs: '17.2',
      legalBalls: 104,
      remainingLegalBalls: 16,
      runRate: 8.08,
      target: null,
      runsRequired: null,
      requiredRunRate: null,
      isFreeHit: false,
    },
    ...overrides,
  };
}

describe('Phase UI-3 — Local flags & TeamBadge provenance', () => {
  it('bundles local MIT-licensed India & Australia SVG flags with zero external CDN URLs', () => {
    const indSvg = readFileSync(path.join(FLAGS_DIR, 'ind.svg'), 'utf8');
    const ausSvg = readFileSync(path.join(FLAGS_DIR, 'aus.svg'), 'utf8');
    const license = readFileSync(path.join(FLAGS_DIR, 'FLAG-ICONS-MIT.txt'), 'utf8');
    const component = readFileSync(path.join(FRONTEND_DIR, 'src/components/TeamBadge.tsx'), 'utf8');

    expect(indSvg).toContain('<svg');
    expect(ausSvg).toContain('<svg');
    expect(license).toContain('MIT License');
    expect(component).not.toMatch(/https?:\/\//i);

    const indHtml = renderToStaticMarkup(
      createElement(TeamBadge, { code: 'IND', name: 'India', isBatting: true }),
    );
    expect(indHtml).toContain('<img');
    expect(indHtml).toContain('width="36"');
    expect(indHtml).toContain('height="26"');
    expect(indHtml).toContain('aria-label="India (IND), currently batting"');

    const unknownHtml = renderToStaticMarkup(
      createElement(TeamBadge, { code: 'XYZ', name: 'Rest of World XI' }),
    );
    expect(unknownHtml).not.toContain('<img');
    expect(unknownHtml).toContain('XYZ');
  });
});

describe('Phase UI-3 — Cricket display helpers & deep links', () => {
  it('filters recent deliveries strictly to active cycle and innings in chronological order', () => {
    const newestFirst: BallEvent[] = [
      makeBall({ seq: 105, cycleNumber: 4, innings: 2, eventCode: '4' }),
      makeBall({ seq: 104, cycleNumber: 4, innings: 2, eventCode: 'Wd', extraType: 'WIDE', isLegal: false }),
      makeBall({ seq: 103, cycleNumber: 4, innings: 1, eventCode: '6' }), // wrong innings
      makeBall({ seq: 102, cycleNumber: 3, innings: 2, eventCode: 'W', isWicket: true }), // wrong cycle
      makeBall({ seq: 101, cycleNumber: 4, innings: 2, eventCode: 'Nb+4', extraType: 'NO_BALL', isLegal: false }),
    ];
    const result = getRecentCycleInningsBalls(newestFirst, 4, 2, 8);
    expect(result.map((b) => b.seq)).toEqual([101, 104, 105]);
    expect(getRecentCycleInningsBalls(newestFirst, 4, null, 8)).toEqual([]);
  });

  it('clamps chase progress cleanly and maps legacy & overview tab params', () => {
    expect(calculateChaseProgress(80, null)).toBe(null);
    expect(calculateChaseProgress(80, 0)).toBe(null);
    expect(calculateChaseProgress(0, 160)).toBe(0);
    expect(calculateChaseProgress(80, 160)).toBe(50);
    expect(calculateChaseProgress(175, 160)).toBe(100);

    expect(formatInningsEndState({ wickets: 10, maxOvers: 20, legalBalls: 108, target: null })).toBe(
      'All out',
    );
    expect(
      formatInningsEndState({
        wickets: 6,
        maxOvers: 20,
        legalBalls: 120,
        target: 150,
        resultSummary: 'Match tied',
      }),
    ).toBe('Match Tied');
    expect(
      formatInningsEndState({ wickets: 3, maxOvers: 20, legalBalls: 110, target: 150, runsRequired: 0 }),
    ).toBe('Target achieved');

    expect(parseMatchTabId('overview')).toBe('live');
    expect(parseMatchTabId('commentary')).toBe('commentary');
    expect(parseMatchTabId('stats')).toBe('stats');
    expect(parseMatchTabId('predictions')).toBe('predictions');
    expect(parseMatchTabId('leaderboard')).toBe('leaderboard');
    expect(parseMatchTabId('ask')).toBe('ask');
    expect(parseMatchTabId('chat')).toBe('chat');
    expect(parseMatchTabId('scorecard')).toBe('scorecard');
  });
});

describe('Phase UI-3 — ScoreboardHeader, MobileStickyScoreboard & MatchSidebar', () => {
  it('renders first-innings scoreboard accurately with zero-delivery safety', () => {
    const html = renderToStaticMarkup(
      createElement(ScoreboardHeader, {
        match: makeMatch(),
        status: 'live',
        lastAppliedSeq: 100,
        errorMessage: null,
        onRetry: () => undefined,
      }),
    );
    expect(html).toContain('140/4');
    expect(html).toContain('17.2');
    expect(html).toContain('8.08');
    expect(html).toContain('104 legal balls');
    expect(html).not.toContain('role="progressbar"');
    expect(html).not.toContain('Required RR');

    const zeroBallHtml = renderToStaticMarkup(
      createElement(ScoreboardHeader, {
        match: makeMatch({
          currentInnings: {
            inningsNumber: 1,
            battingTeam: 'IND',
            bowlingTeam: 'AUS',
            runs: 0,
            wickets: 0,
            overs: '0.0',
            legalBalls: 0,
            remainingLegalBalls: 120,
            runRate: null,
            target: null,
            runsRequired: null,
            requiredRunRate: null,
            isFreeHit: false,
          },
        }),
        status: 'live',
        lastAppliedSeq: 0,
        errorMessage: null,
        onRetry: () => undefined,
      }),
    );
    expect(zeroBallHtml).toContain('0/0');
    expect(zeroBallHtml).not.toContain('NaN');
    expect(zeroBallHtml).not.toContain('Infinity');
  });

  it('renders chase progress, free hit, recent extras/wickets, and never labels cached as live', () => {
    const chaseMatch = makeMatch({
      currentInnings: {
        inningsNumber: 2,
        battingTeam: 'AUS',
        bowlingTeam: 'IND',
        runs: 145,
        wickets: 6,
        overs: '18.2',
        legalBalls: 110,
        remainingLegalBalls: 10,
        runRate: 7.91,
        target: 160,
        runsRequired: 15,
        requiredRunRate: 9.0,
        isFreeHit: true,
      },
    });
    const balls: BallEvent[] = [
      makeBall({ seq: 202, eventCode: 'Wd', extraType: 'WIDE', isLegal: false }),
      makeBall({ seq: 201, eventCode: '4lb', extraType: 'LEG_BYE', totalRuns: 4, isBoundary: false }),
      makeBall({ seq: 200, eventCode: 'W', isWicket: true }),
      makeBall({ seq: 199, cycleNumber: 3, innings: 2, eventCode: '6' }), // stale cycle excluded
    ];

    const html = renderToStaticMarkup(
      createElement(ScoreboardHeader, {
        match: chaseMatch,
        status: 'reconnecting',
        lastAppliedSeq: 202,
        recentBalls: balls,
        errorMessage: null,
        onRetry: () => undefined,
      }),
    );
    expect(html).toContain('Free Hit');
    expect(html).toContain('Reconnecting');
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-valuenow="145"');
    expect(html).toContain('aria-valuemax="160"');
    expect(html).toContain('Need 15 runs from 10 balls');
    expect(html).toContain('Wd');
    expect(html).toContain('4lb');
    // 4lb must use neutral extra styling, NOT boundary green.
    expect(html).not.toMatch(/aria-label="4lb"[^>]*#009270/);
    // Stale cycle 3 six must NOT appear in cycle 4 recent strip.
    expect(html).not.toContain('aria-label="6"');

    const cachedHtml = renderToStaticMarkup(
      createElement(ScoreboardHeader, {
        match: chaseMatch,
        status: 'offline',
        isFromCache: true,
        lastAppliedSeq: 202,
        errorMessage: null,
        onRetry: () => undefined,
      }),
    );
    expect(cachedHtml).toContain('Cached Snapshot');
    expect(cachedHtml).not.toContain('>Live<');
  });

  it('renders MobileStickyScoreboard flush under AppShell header without live-region spam', () => {
    const html = renderToStaticMarkup(
      createElement(MobileStickyScoreboard, {
        match: makeMatch(),
        status: 'error',
      }),
    );
    expect(html).toContain('top-14');
    expect(html).toContain('140/4');
    expect(html).toContain('Disconn.');
    expect(html).not.toContain('aria-live');
    expect(html).not.toContain('role="status"');
  });

  it('renders MatchSidebar matchup only for current cycle/innings and avoids duplicate panels', () => {
    const activeHtml = renderToStaticMarkup(
      createElement(MatchSidebar, {
        match: makeMatch(),
        latestBall: makeBall({ cycleNumber: 4, innings: 1 }),
        commentaryMode: 'disabled',
        activeTab: 'live',
        onSelectTab: () => undefined,
      }),
    );
    expect(activeHtml).toContain('G. Maxwell');
    expect(activeHtml).toContain('J. Bumrah');
    expect(activeHtml).toContain('Over Predictions');
    expect(activeHtml).toContain('Ask the Match');

    const staleHtml = renderToStaticMarkup(
      createElement(MatchSidebar, {
        match: makeMatch(),
        latestBall: makeBall({ cycleNumber: 3, innings: 2 }),
        commentaryMode: null,
        activeTab: 'live',
        onSelectTab: () => undefined,
      }),
    );
    expect(staleHtml).not.toContain('Latest Delivery Matchup');
  });

  it('replaces outdated in-memory session copy on LoginPage', () => {
    const html = renderToStaticMarkup(
      createElement(MemoryRouter, {
        initialEntries: ['/login'],
        children: createElement(LoginPage),
      }),
    );
    expect(html).toContain('persists across refreshes until it expires or you sign out');
    expect(html).not.toContain('kept in memory only');
  });
});
