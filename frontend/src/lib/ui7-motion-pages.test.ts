import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import {
  classifyDeliveryFeedback,
  detectChangedLeaderboardUsers,
  hasScoreChanged,
  shouldTriggerDeliveryFeedback,
} from './motion';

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

import { AdminPage } from '../pages/AdminPage';
import { LoginPage } from '../pages/LoginPage';
import { NotFoundPage } from '../pages/NotFoundPage';
import { ProfilePage } from '../pages/ProfilePage';
import { SignupPage } from '../pages/SignupPage';

const INDEX_CSS_PATH = path.resolve(__dirname, '../index.css');

describe('Phase UI-7 — Motion tokens, delivery classification & replay safeguards', () => {
  it('defines centralized CSS motion durations and disables animations under reduced motion', () => {
    const css = readFileSync(INDEX_CSS_PATH, 'utf8');
    for (const token of [
      '--kb-dur-fast: 150ms',
      '--kb-dur-std: 200ms',
      '--kb-dur-score: 260ms',
      '--kb-dur-emphasis: 700ms',
      '--kb-dur-wicket: 800ms',
      '.kb-live-pulse',
      '.kb-skeleton',
      '.kb-anim-score-pop',
      '.kb-anim-four',
      '.kb-anim-six',
      '.kb-anim-wicket',
      '.kb-anim-feed-enter',
      '.kb-anim-tab-enter',
      '.kb-tab-active-underline',
      '.kb-anim-point-bump',
      '.kb-anim-ai-enter',
      '.kb-anim-drawer',
      'prefers-reduced-motion: reduce',
    ]) {
      expect(css).toContain(token);
    }
  });

  it('classifies actual boundaries and wickets without treating 4 leg-byes as a boundary', () => {
    expect(classifyDeliveryFeedback({ isWicket: false, isBoundary: true, battingRuns: 4 })).toBe('four');
    expect(classifyDeliveryFeedback({ isWicket: false, isBoundary: true, battingRuns: 6 })).toBe('six');
    expect(classifyDeliveryFeedback({ isWicket: true, isBoundary: false, battingRuns: 0 })).toBe('wicket');
    // Wicket takes precedence even on unusual combinations
    expect(classifyDeliveryFeedback({ isWicket: true, isBoundary: true, battingRuns: 4 })).toBe('wicket');
    // 4 byes / 4 leg-byes / non-boundary 4 runs never trigger boundary celebration
    expect(classifyDeliveryFeedback({ isWicket: false, isBoundary: false, battingRuns: 0 })).toBe('none');
    expect(classifyDeliveryFeedback({ isWicket: false, isBoundary: false, battingRuns: 4 })).toBe('none');
  });

  it('suppresses animations on hydration, duplicates, catch-up bursts, offline, and stale cycles', () => {
    const sixBall = {
      seq: 51,
      cycleNumber: 5,
      innings: 1,
      isWicket: false,
      isBoundary: true,
      battingRuns: 6,
    };

    // Initial hydration
    expect(
      shouldTriggerDeliveryFeedback({
        prevSeq: null,
        ball: sixBall,
        currentCycle: 5,
        currentInnings: 1,
        isLiveConnected: true,
      }),
    ).toBe('none');

    // Duplicate seq
    expect(
      shouldTriggerDeliveryFeedback({
        prevSeq: 51,
        ball: sixBall,
        currentCycle: 5,
        currentInnings: 1,
        isLiveConnected: true,
      }),
    ).toBe('none');

    // Reconnect catch-up burst (gap > 1)
    expect(
      shouldTriggerDeliveryFeedback({
        prevSeq: 40,
        ball: sixBall,
        currentCycle: 5,
        currentInnings: 1,
        isLiveConnected: true,
      }),
    ).toBe('none');

    // Offline / cached snapshot
    expect(
      shouldTriggerDeliveryFeedback({
        prevSeq: 50,
        ball: sixBall,
        currentCycle: 5,
        currentInnings: 1,
        isLiveConnected: false,
      }),
    ).toBe('none');

    // Stale cycle
    expect(
      shouldTriggerDeliveryFeedback({
        prevSeq: 50,
        ball: { ...sixBall, cycleNumber: 4 },
        currentCycle: 5,
        currentInnings: 1,
        isLiveConnected: true,
      }),
    ).toBe('none');

    // Genuinely new single-step live delivery
    expect(
      shouldTriggerDeliveryFeedback({
        prevSeq: 50,
        ball: sixBall,
        currentCycle: 5,
        currentInnings: 1,
        isLiveConnected: true,
      }),
    ).toBe('six');

    expect(hasScoreChanged(null, 'demo:5:1:10/0')).toBe(false);
    expect(hasScoreChanged('demo:5:1:10/0', 'demo:5:1:10/0')).toBe(false);
    expect(hasScoreChanged('demo:5:1:10/0', 'demo:5:1:16/0')).toBe(true);
  });

  it('detects leaderboard point changes only after an initial non-empty snapshot', () => {
    expect(detectChangedLeaderboardUsers(null, [{ userId: 'u1', points: 10 }]).size).toBe(0);
    expect(detectChangedLeaderboardUsers(new Map(), [{ userId: 'u1', points: 10 }]).size).toBe(0);

    const prev = new Map([
      ['u1', 10],
      ['u2', 20],
    ]);
    const changed = detectChangedLeaderboardUsers(prev, [
      { userId: 'u1', points: 20 },
      { userId: 'u2', points: 20 },
      { userId: 'u3', points: 10 }, // newly added user is not flagged as bumped
    ]);
    expect([...changed]).toEqual(['u1']);
  });
});

describe('Phase UI-7 — Account, Admin, and NotFound page polish', () => {
  it('renders polished Login and Signup pages with branding and accurate policies', () => {
    mockAuth.isAuthenticated = false;
    mockAuth.token = null;
    mockAuth.user = null;

    const loginHtml = renderToStaticMarkup(
      createElement(MemoryRouter, {
        initialEntries: ['/login'],
        children: createElement(LoginPage),
      }),
    );
    expect(loginHtml).toContain('Krikbuzz');
    expect(loginHtml).toContain('Sign in');
    expect(loginHtml).toContain('persists across refreshes until it expires or you sign out');
    expect(loginHtml).not.toMatch(/google|apple|forgot password/i);

    const signupHtml = renderToStaticMarkup(
      createElement(MemoryRouter, {
        initialEntries: ['/signup'],
        children: createElement(SignupPage),
      }),
    );
    expect(signupHtml).toContain('Create account');
    expect(signupHtml).toContain('FAN');
    expect(signupHtml).toContain('Minimum 8 characters, maximum 72 UTF-8 bytes.');
  });

  it('renders ProfilePage with initials avatar, role badge, and push subscriptions card', () => {
    mockAuth.isAuthenticated = true;
    mockAuth.token = 'tok';
    mockAuth.user = { id: 'u1', name: 'Riya Verma', email: 'riya@test.dev', role: 'FAN' };

    const html = renderToStaticMarkup(
      createElement(MemoryRouter, {
        initialEntries: ['/profile'],
        children: createElement(ProfilePage),
      }),
    );
    expect(html).toContain('RV');
    expect(html).toContain('Riya Verma');
    expect(html).toContain('riya@test.dev');
    expect(html).toContain('Wicket Push Subscriptions');
    expect(html).toContain('Recent Prediction History');
  });

  it('renders AdminPage with authorized step control only and NotFoundPage cleanly', () => {
    mockAuth.isAuthenticated = true;
    mockAuth.token = 'tok';
    mockAuth.user = { id: 'a1', name: 'Match Admin', email: 'admin@test.dev', role: 'ADMIN' };

    const adminHtml = renderToStaticMarkup(
      createElement(MemoryRouter, {
        initialEntries: ['/admin'],
        children: createElement(AdminPage),
      }),
    );
    expect(adminHtml).toContain('Admin Console');
    expect(adminHtml).toContain('Simulate Next Delivery');
    expect(adminHtml).not.toMatch(/reset database|delete match/i);

    const notFoundHtml = renderToStaticMarkup(
      createElement(MemoryRouter, {
        initialEntries: ['/missing'],
        children: createElement(NotFoundPage),
      }),
    );
    expect(notFoundHtml).toContain('404');
    expect(notFoundHtml).toContain('Page not found');
    expect(notFoundHtml).toContain('href="/"');
    expect(notFoundHtml).toContain('href="/matches/demo"');
  });
});
