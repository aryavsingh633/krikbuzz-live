import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import type { InningsSummaryApiResponse, InningsSummaryStreamEvent } from '../types/realtime';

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

import { AskMatchPanel, getSuggestedAskQuestions } from '../components/AskMatchPanel';
import { ChatPanel } from '../components/ChatPanel';
import {
  InningsSummaryPanel,
  mergeLiveInningsSummary,
} from '../components/InningsSummaryPanel';

const COMPONENTS_DIR = path.resolve(__dirname, '../components');
const PAGES_DIR = path.resolve(__dirname, '../pages');

function makeSummaryEvent(
  overrides: Partial<InningsSummaryStreamEvent> = {},
): InningsSummaryStreamEvent {
  return {
    type: 'innings.summary',
    matchId: 'demo',
    cycleNumber: 5,
    inningsNumber: 1,
    terminalSeq: 220,
    summary: {
      id: 'sum-1',
      matchId: 'demo',
      matchCycleId: 'cyc-5',
      cycleNumber: 5,
      inningsId: 'inn-1',
      inningsNumber: 1,
      terminalSeq: 220,
      provider: 'groq',
      model: 'openai/gpt-oss-20b',
      generatedAt: '2026-12-25T14:00:00.000Z',
      snapshot: {
        matchId: 'demo',
        cycleNumber: 5,
        inningsNumber: 1,
        battingTeam: { code: 'IND', name: 'India' },
        bowlingTeam: { code: 'AUS', name: 'Australia' },
        totalRuns: 162,
        wickets: 6,
        legalBalls: 120,
        maxOvers: 20,
        overs: '20.0',
        runRate: 8.1,
        targetRuns: null,
        chaseOutcome: null,
        marginText: null,
        completionReason: 'MAX_OVERS',
        terminalSeq: 220,
      },
      highlights: [
        { factId: 'f1', category: 'TOP_BATTER', title: 'Top Knock', description: 'Led the batting.', factLine: '72 (45b)' },
        { factId: 'f2', category: 'TOP_BOWLER', title: 'Best Spell', description: 'Took key wickets.', factLine: '3/24 (4.0)' },
        { factId: 'f3', category: 'BEST_OVER', title: 'Big Over', description: 'Accelerated late.', factLine: '19 runs in Ov 18' },
      ],
    },
    ...overrides,
  };
}

describe('Phase UI-6 — Ask the Match & Voice safeguards', () => {
  it('adapts suggested questions to innings and omits RRR during first innings', () => {
    const inn1 = getSuggestedAskQuestions(1);
    expect(inn1).toContain('What is the current score?');
    expect(inn1).not.toContain('What is the required run rate?');

    const inn2 = getSuggestedAskQuestions(2);
    expect(inn2).toContain('What is the required run rate?');
  });

  it('renders AskMatchPanel with AI identity, grounding disclosure, and offline disabling', () => {
    const onlineHtml = renderToStaticMarkup(
      createElement(AskMatchPanel, {
        matchId: 'demo',
        active: true,
        streamStatus: 'live',
        currentInningsNumber: 1,
      }),
    );
    expect(onlineHtml).toContain('Krikbuzz AI');
    expect(onlineHtml).toContain('Ask the Match');
    expect(onlineHtml).toContain('Suggested Questions');
    expect(onlineHtml).not.toContain('What is the required run rate?');
    expect(onlineHtml).not.toMatch(/confidence|guaranteed accurate/i);

    const offlineHtml = renderToStaticMarkup(
      createElement(AskMatchPanel, {
        matchId: 'demo',
        active: true,
        streamStatus: 'offline',
        isFromCache: true,
        currentInningsNumber: 2,
      }),
    );
    expect(offlineHtml).toContain('Offline');
    expect(offlineHtml).toContain('disabled=""');
  });

  it('keeps AskMatchPanel free of dangerouslySetInnerHTML and preserves voice cleanup guards', () => {
    const src = readFileSync(path.join(COMPONENTS_DIR, 'AskMatchPanel.tsx'), 'utf8');
    expect(src).not.toMatch(/dangerouslySetInnerHTML\s*=/);
    expect(src).toContain('cancelVoiceRef.current()');
    expect(src).toContain('stopTtsRef.current()');
    expect(src).toContain('isDocumentVisibleNow()');
    expect(src).toContain('never auto-submit');
  });
});

describe('Phase UI-6 — Fan Zone chat & moderation safeguards', () => {
  it('renders unauthenticated Fan Zone state with moderation notice and shared WS badge', () => {
    mockAuth.isAuthenticated = false;
    mockAuth.token = null;
    mockAuth.user = null;

    const html = renderToStaticMarkup(
      createElement(MemoryRouter, {
        children: createElement(ChatPanel, {
          matchId: 'demo',
          syncVersion: 0,
          registerChatListener: () => undefined,
          wsStatus: 'live',
        }),
      }),
    );
    expect(html).toContain('Fan Zone');
    expect(html).toContain('Moderated');
    expect(html).toContain('Live');
    expect(html).toContain('href="/login"');
    expect(html).toContain('href="/signup"');
    expect(html).not.toMatch(/online fans|verified badge/i);
  });

  it('renders authenticated composer with 500-char counter and zero unsafe HTML', () => {
    mockAuth.isAuthenticated = true;
    mockAuth.token = 'tok';
    mockAuth.user = { id: 'u1', name: 'Priya', email: 'priya@test.dev', role: 'FAN' };

    const html = renderToStaticMarkup(
      createElement(MemoryRouter, {
        children: createElement(ChatPanel, {
          matchId: 'demo',
          syncVersion: 0,
          registerChatListener: () => undefined,
          wsStatus: 'reconnecting',
        }),
      }),
    );
    expect(html).toContain('0 / 500');
    expect(html).toContain('Reconnecting');
    expect(html).toContain('Send a message');

    const src = readFileSync(path.join(COMPONENTS_DIR, 'ChatPanel.tsx'), 'utf8');
    expect(src).not.toMatch(/dangerouslySetInnerHTML\s*=/);
    expect(src).toContain('err.status === 422');
    expect(src).toContain('err.status === 429');
    expect(src).toContain('err.status === 503');
  });
});

describe('Phase UI-6 — Innings insights & single-instance architecture', () => {
  it('merges live summaries strictly for matching match and cycle and deduplicates by id', () => {
    const base: InningsSummaryApiResponse = {
      matchId: 'demo',
      cycleNumber: 5,
      cycleStatus: 'LIVE',
      summaries: [
        {
          inningsNumber: 1,
          inningsId: 'inn-1',
          inningsStatus: 'COMPLETED',
          status: 'PENDING',
          errorCode: null,
          attempts: 0,
          maxAttempts: 3,
          summary: null,
        },
      ],
    };

    // Wrong cycle ignored
    expect(mergeLiveInningsSummary(base, makeSummaryEvent({ cycleNumber: 4 }), 'demo', 5)).toBe(base);
    // Wrong match ignored
    expect(mergeLiveInningsSummary(base, makeSummaryEvent({ matchId: 'other' }), 'demo', 5)).toBe(base);

    const updated = mergeLiveInningsSummary(base, makeSummaryEvent(), 'demo', 5);
    expect(updated?.summaries[0]?.status).toBe('COMPLETED');
    expect(updated?.summaries[0]?.summary?.highlights).toHaveLength(3);

    // Duplicate event is a no-op
    expect(mergeLiveInningsSummary(updated, makeSummaryEvent(), 'demo', 5)).toBe(updated);
  });

  it('renders InningsSummaryPanel heading and cycle selector cleanly', () => {
    const html = renderToStaticMarkup(
      createElement(InningsSummaryPanel, {
        matchId: 'demo',
        currentCycleNumber: 5,
        syncVersion: 0,
        registerSummaryListener: () => undefined,
      }),
    );
    expect(html).toContain('AI Innings Insights');
    expect(html).toContain('Cycle #5 (Current)');
  });

  it('mounts exactly one AskMatchPanel, ChatPanel, and InningsSummaryPanel with mobile AI shortcut', () => {
    const pageSrc = readFileSync(path.join(PAGES_DIR, 'LiveMatchPage.tsx'), 'utf8');
    expect((pageSrc.match(/<AskMatchPanel\b/g) ?? []).length).toBe(1);
    expect((pageSrc.match(/<ChatPanel\b/g) ?? []).length).toBe(1);
    expect((pageSrc.match(/<InningsSummaryPanel\b/g) ?? []).length).toBe(1);
    expect(pageSrc).toContain("activeTab !== 'ask'");
    expect(pageSrc).toContain("setActiveTab('ask')");
    expect(pageSrc).toContain('Open Ask the Match AI assistant');
  });
});
