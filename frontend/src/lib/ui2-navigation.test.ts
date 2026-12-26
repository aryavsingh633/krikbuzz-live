import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PublicUser } from '../types/auth';
import type { MatchSummary } from '../types/realtime';

const mockAuthState = vi.hoisted(() => ({
  token: null as string | null,
  user: null as PublicUser | null,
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
    useAuth: () => mockAuthState,
  };
});

import { AppShell } from '../components/AppShell';
import { BrandLogo } from '../components/BrandLogo';
import {
  FeaturedMatchCard,
  FeaturedMatchSkeleton,
  MatchSummaryCard,
} from '../components/FeaturedMatchCard';
import { TeamBadge } from '../components/TeamBadge';
import { UserAccountMenu } from '../components/UserAccountMenu';
import {
  formatChaseRequirement,
  getActiveNavKey,
  getUserInitials,
  parseMatchTabId,
} from './match-ui';
import { HomePage } from '../pages/HomePage';

function makeFirstInningsMatch(overrides: Partial<MatchSummary> = {}): MatchSummary {
  return {
    id: 'demo',
    title: 'India vs Australia (Simulated T20)',
    isSimulated: true,
    status: 'LIVE',
    lastSeq: 42,
    cycleNumber: 3,
    maxOvers: 20,
    resultSummary: null,
    teamA: { code: 'IND', name: 'India' },
    teamB: { code: 'AUS', name: 'Australia' },
    currentInnings: {
      inningsNumber: 1,
      battingTeam: 'IND',
      bowlingTeam: 'AUS',
      runs: 84,
      wickets: 2,
      overs: '10.2',
      legalBalls: 62,
      remainingLegalBalls: 58,
      runRate: 8.13,
      target: null,
      runsRequired: null,
      requiredRunRate: null,
      isFreeHit: false,
    },
    ...overrides,
  };
}

function makeChaseMatch(): MatchSummary {
  return makeFirstInningsMatch({
    currentInnings: {
      inningsNumber: 2,
      battingTeam: 'AUS',
      bowlingTeam: 'IND',
      runs: 121,
      wickets: 4,
      overs: '15.0',
      legalBalls: 90,
      remainingLegalBalls: 30,
      runRate: 8.07,
      target: 165,
      runsRequired: 44,
      requiredRunRate: 8.8,
      isFreeHit: true,
    },
  });
}

function makeCompletedMatch(): MatchSummary {
  return makeFirstInningsMatch({
    status: 'COMPLETED',
    resultSummary: 'India won by 18 runs',
    currentInnings: {
      inningsNumber: 2,
      battingTeam: 'AUS',
      bowlingTeam: 'IND',
      runs: 146,
      wickets: 10,
      overs: '18.4',
      legalBalls: 112,
      remainingLegalBalls: 8,
      runRate: 7.82,
      target: 165,
      runsRequired: 19,
      requiredRunRate: 14.25,
      isFreeHit: false,
    },
  });
}

describe('Phase UI-2 — Pure navigation & formatting helpers', () => {
  it('validates ?tab= query strings against existing match tabs', () => {
    expect(parseMatchTabId('leaderboard')).toBe('leaderboard');
    expect(parseMatchTabId('Predictions')).toBe('predictions');
    expect(parseMatchTabId('ask')).toBe('ask');
    expect(parseMatchTabId('chat')).toBe('chat');
    expect(parseMatchTabId('scorecard')).toBe('scorecard');
    expect(parseMatchTabId('unknown')).toBe('live');
    expect(parseMatchTabId(null)).toBe('live');
  });

  it('derives initials and resolves active nav keys cleanly', () => {
    expect(getUserInitials('Virat Kohli')).toBe('VK');
    expect(getUserInitials('Rohan')).toBe('RO');
    expect(getUserInitials('   ')).toBe('KB');

    expect(getActiveNavKey('/', '')).toBe('home');
    expect(getActiveNavKey('/matches/demo', '')).toBe('matches');
    expect(getActiveNavKey('/matches/demo', '?tab=predictions')).toBe('matches');
    expect(getActiveNavKey('/matches/demo', '?tab=leaderboard')).toBe('leaderboard');
    expect(getActiveNavKey('/profile', '')).toBe('profile');
    expect(getActiveNavKey('/admin', '')).toBe('admin');
    expect(getActiveNavKey('/login', '')).toBe(null);
  });

  it('formats chase requirements only from authoritative fields', () => {
    expect(
      formatChaseRequirement({ target: 165, runsRequired: 44, remainingLegalBalls: 30 }),
    ).toBe('Need 44 runs from 30 balls');
    expect(
      formatChaseRequirement({ target: 165, runsRequired: 1, remainingLegalBalls: 1 }),
    ).toBe('Need 1 run from 1 ball');
    expect(formatChaseRequirement({ target: 165 })).toBe('Target 165');
    expect(formatChaseRequirement({ target: null, runsRequired: 10 })).toBe(null);
    expect(
      formatChaseRequirement({
        target: 165,
        runsRequired: 19,
        remainingLegalBalls: 8,
        resultSummary: 'India won by 18 runs',
      }),
    ).toBe(null);
  });
});

describe('Phase UI-2 — Brand identity, TeamBadge, and match cards', () => {
  it('renders original inline BrandLogo and accessible TeamBadge fallbacks', () => {
    const logoHtml = renderToStaticMarkup(createElement(BrandLogo));
    expect(logoHtml).toContain('Krikbuzz');
    expect(logoHtml).toContain('Live');
    expect(logoHtml).toContain('<svg');

    const indHtml = renderToStaticMarkup(
      createElement(TeamBadge, { code: 'IND', name: 'India', isBatting: true }),
    );
    expect(indHtml).toContain('aria-label="India (IND), currently batting"');

    const unknownHtml = renderToStaticMarkup(
      createElement(TeamBadge, { code: 'XYZ', name: 'Unknown XI' }),
    );
    expect(unknownHtml).toContain('aria-label="Unknown XI (XYZ)"');
    expect(unknownHtml).toContain('XYZ');
  });

  it('renders first innings, chase, completed, waiting, and cached FeaturedMatchCard states', () => {
    const firstInnHtml = renderToStaticMarkup(
      createElement(MemoryRouter, {
        children: createElement(FeaturedMatchCard, { match: makeFirstInningsMatch() }),
      }),
    );
    expect(firstInnHtml).toContain('India vs Australia (Simulated T20)');
    expect(firstInnHtml).toContain('84/2');
    expect(firstInnHtml).toContain('8.13');
    expect(firstInnHtml).toContain('Simulated');
    expect(firstInnHtml).toContain('href="/matches/demo"');
    expect(firstInnHtml).not.toContain('Target');
    expect(firstInnHtml).not.toContain('RRR');
    expect(firstInnHtml).not.toContain('Free Hit');
    // Primary CTA link must not wrap nested button controls.
    expect(firstInnHtml).not.toMatch(/<a[^>]*>[\s\S]*?<button/);

    const chaseHtml = renderToStaticMarkup(
      createElement(MemoryRouter, {
        children: createElement(FeaturedMatchCard, { match: makeChaseMatch() }),
      }),
    );
    expect(chaseHtml).toContain('Free Hit');
    expect(chaseHtml).toContain('165');
    expect(chaseHtml).toContain('8.80');
    expect(chaseHtml).toContain('Need 44 runs from 30 balls');

    const completedHtml = renderToStaticMarkup(
      createElement(MemoryRouter, {
        children: createElement(FeaturedMatchCard, { match: makeCompletedMatch() }),
      }),
    );
    expect(completedHtml).toContain('Completed');
    expect(completedHtml).toContain('India won by 18 runs');
    expect(completedHtml).not.toContain('Need 19 runs');

    const waitingHtml = renderToStaticMarkup(
      createElement(MemoryRouter, {
        children: createElement(FeaturedMatchCard, {
          match: makeFirstInningsMatch({ currentInnings: null }),
        }),
      }),
    );
    expect(waitingHtml).toContain('waiting for the first delivery');

    // Stale/offline cached snapshots must NEVER be labeled Live.
    const cachedHtml = renderToStaticMarkup(
      createElement(MemoryRouter, {
        children: createElement(FeaturedMatchCard, {
          match: makeFirstInningsMatch({ status: 'LIVE' }),
          isStaleOrOffline: true,
        }),
      }),
    );
    expect(cachedHtml).toContain('Cached Snapshot');
    expect(cachedHtml).not.toContain('>Live<');
  });

  it('renders compact MatchSummaryCard and FeaturedMatchSkeleton cleanly', () => {
    const cardHtml = renderToStaticMarkup(
      createElement(MemoryRouter, {
        children: createElement(MatchSummaryCard, {
          match: makeFirstInningsMatch({ id: 'm2', title: 'England vs New Zealand' }),
        }),
      }),
    );
    expect(cardHtml).toContain('England vs New Zealand');
    expect(cardHtml).toContain('href="/matches/m2"');

    const skelHtml = renderToStaticMarkup(createElement(FeaturedMatchSkeleton));
    expect(skelHtml).toContain('aria-busy="true"');
  });
});

describe('Phase UI-2 — Navigation & role visibility', () => {
  beforeEach(() => {
    mockAuthState.token = null;
    mockAuthState.user = null;
    mockAuthState.isAuthenticated = false;
  });

  it('renders unauthenticated header and mobile bottom navigation without Admin or logout', () => {
    const html = renderToStaticMarkup(
      createElement(MemoryRouter, {
        initialEntries: ['/'],
        children: createElement(AppShell, { children: createElement('div', null, 'Content') }),
      }),
    );
    expect(html).toContain('aria-label="Primary"');
    expect(html).toContain('aria-label="Mobile navigation"');
    expect(html).toContain('env(safe-area-inset-bottom)');
    expect(html).toContain('id="main-content"');
    expect(html).toContain('aria-current="page"');
    expect(html).toContain('href="/matches/demo?tab=leaderboard"');
    expect(html).toContain('href="/login"');
    expect(html).toContain('href="/signup"');
    expect(html).not.toContain('href="/admin"');
    expect(html).not.toContain('Sign out');
  });

  it('renders FAN account menu and Profile link without exposing Admin', () => {
    mockAuthState.token = 'tok';
    mockAuthState.isAuthenticated = true;
    mockAuthState.user = { id: 'u1', name: 'Priya Sharma', email: 'priya@test.dev', role: 'FAN' };

    const html = renderToStaticMarkup(
      createElement(MemoryRouter, {
        initialEntries: ['/matches/demo?tab=leaderboard'],
        children: createElement(AppShell, { children: createElement('div', null, 'Board') }),
      }),
    );
    expect(html).toContain('PS');
    expect(html).toContain('Priya Sharma');
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain('href="/profile"');
    expect(html).not.toContain('href="/admin"');
    // Menu starts closed so Sign out is not exposed directly in the header bar.
    expect(html).not.toContain('Sign out');
  });

  it('shows Admin navigation for ADMIN role and marks active route', () => {
    mockAuthState.token = 'tok';
    mockAuthState.isAuthenticated = true;
    mockAuthState.user = { id: 'a1', name: 'Match Admin', email: 'admin@test.dev', role: 'ADMIN' };

    const html = renderToStaticMarkup(
      createElement(MemoryRouter, {
        initialEntries: ['/admin'],
        children: createElement(AppShell, { children: createElement('div', null, 'Admin') }),
      }),
    );
    expect(html).toContain('href="/admin"');
    expect(html).toContain('aria-current="page"');

    const menuHtml = renderToStaticMarkup(
      createElement(MemoryRouter, {
        children: createElement(UserAccountMenu, {
          user: mockAuthState.user,
          onLogout: () => undefined,
        }),
      }),
    );
    expect(menuHtml).toContain('aria-expanded="false"');
    expect(menuHtml).toContain('MA');
  });

  it('renders HomePage skeleton, feature shortcuts, and avoids fake statistics', () => {
    const html = renderToStaticMarkup(
      createElement(MemoryRouter, {
        initialEntries: ['/'],
        children: createElement(HomePage),
      }),
    );
    expect(html).toContain('Live Cricket Match Centre');
    expect(html).toContain('aria-label="Loading featured match"');
    expect(html).toContain('href="/matches/demo?tab=predictions"');
    expect(html).toContain('href="/matches/demo?tab=leaderboard"');
    expect(html).toContain('href="/matches/demo?tab=ask"');
    expect(html).toContain('href="/matches/demo?tab=chat"');
    expect(html).not.toContain('HTTP API Health');
    expect(html).not.toContain('GET /api/health');
    expect(html).not.toContain('api-health-heading');
    expect(html).not.toMatch(/active fans|accuracy|win probability/i);
  });
});
