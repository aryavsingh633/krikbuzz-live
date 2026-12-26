import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { FeaturedMatchCard, MatchSummaryCard } from '../components/FeaturedMatchCard';
import type { MatchSummary } from '../types/realtime';

const SRC_DIR = path.resolve(__dirname, '..');

const completedDemo2: MatchSummary = {
  id: 'demo-2',
  title: 'ENG vs SA — Simulated T20',
  isSimulated: true,
  simEnabled: false,
  status: 'COMPLETED',
  lastSeq: 225,
  cycleNumber: 2,
  maxOvers: 20,
  resultSummary: 'SA won by 4 wickets',
  teamA: { code: 'ENG', name: 'England (Simulated)' },
  teamB: { code: 'SA', name: 'South Africa (Simulated)' },
  currentInnings: {
    inningsNumber: 2,
    battingTeam: 'SA',
    bowlingTeam: 'ENG',
    runs: 175,
    wickets: 6,
    overs: '18.4',
    legalBalls: 112,
    remainingLegalBalls: 8,
    runRate: 9.38,
    target: 174,
    runsRequired: 0,
    requiredRunRate: null,
    isFreeHit: false,
  },
};

describe('Completed match lifecycle UI', () => {
  it('displays Completed status, final score, and result without live pulse on homepage cards', () => {
    const featuredHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(FeaturedMatchCard, { match: completedDemo2 }),
      ),
    );
    expect(featuredHtml).toContain('Completed');
    expect(featuredHtml).toContain('SA won by 4 wickets');
    expect(featuredHtml).toContain('175/6');
    expect(featuredHtml).not.toContain('kb-live-pulse');
    expect(featuredHtml).toContain('Scorecard');
    expect(featuredHtml).toContain('Commentary');

    const compactHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(MatchSummaryCard, { match: completedDemo2 }),
      ),
    );
    expect(compactHtml).toContain('Completed');
    expect(compactHtml).toContain('SA won by 4 wickets');
    expect(compactHtml).not.toContain('kb-live-pulse');
  });

  it('guards admin-only restart controls, completed header state, and terminal WS refresh', () => {
    const livePage = readFileSync(path.join(SRC_DIR, 'pages/LiveMatchPage.tsx'), 'utf8');
    const adminPage = readFileSync(path.join(SRC_DIR, 'pages/AdminPage.tsx'), 'utf8');
    const streamHook = readFileSync(path.join(SRC_DIR, 'hooks/useMatchStream.ts'), 'utf8');
    const homePage = readFileSync(path.join(SRC_DIR, 'pages/HomePage.tsx'), 'utf8');

    expect(livePage).toContain("match?.status === 'COMPLETED'");
    expect(livePage).toContain("user?.role === 'ADMIN'");
    expect(livePage).toContain('Start New Cycle');
    expect(adminPage).toContain('restartMatchCycleRequest');
    expect(adminPage).toContain("match?.status === 'COMPLETED'");
    expect(adminPage).toContain('Match Completed');
    expect(streamHook).toContain('looksMatchTerminal');
    expect(homePage).toContain("m.status === 'COMPLETED' ? 'Done' : 'Sim'");
  });
});
