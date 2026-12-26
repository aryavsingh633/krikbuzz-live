import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { MatchSummaryCard } from '../components/FeaturedMatchCard';
import { TeamBadge } from '../components/TeamBadge';
import type { MatchSummary } from '../types/realtime';

const SRC_DIR = path.resolve(__dirname, '..');

const engSaMatch: MatchSummary = {
  id: 'demo-2',
  title: 'ENG vs SA — Simulated T20',
  isSimulated: true,
  status: 'LIVE',
  lastSeq: 12,
  cycleNumber: 1,
  maxOvers: 20,
  resultSummary: null,
  teamA: { code: 'ENG', name: 'England (Simulated)' },
  teamB: { code: 'SA', name: 'South Africa (Simulated)' },
  currentInnings: {
    inningsNumber: 1,
    battingTeam: 'ENG',
    bowlingTeam: 'SA',
    runs: 22,
    wickets: 1,
    overs: '2.0',
    legalBalls: 12,
    remainingLegalBalls: 108,
    runRate: 11,
    target: null,
    runsRequired: null,
    requiredRunRate: null,
    isFreeHit: false,
  },
};

describe('Multi-match (ENG vs SA) frontend support', () => {
  it('renders bundled local SVG flags for ENG and SA without external URLs', () => {
    const engHtml = renderToStaticMarkup(
      createElement(TeamBadge, { code: 'ENG', name: 'England (Simulated)', isBatting: true }),
    );
    const saHtml = renderToStaticMarkup(
      createElement(TeamBadge, { code: 'SA', name: 'South Africa (Simulated)' }),
    );
    expect(engHtml).toContain('<img');
    expect(saHtml).toContain('<img');
    expect(engHtml).not.toMatch(/src="https?:\/\//);
    expect(saHtml).not.toMatch(/src="https?:\/\//);
    expect(engHtml).toMatch(/src="(data:image\/svg\+xml|\/assets\/eng)/);
    expect(saHtml).toMatch(/src="(data:image\/svg\+xml|\/assets\/za)/);
  });

  it('renders MatchSummaryCard for demo-2 with simulated label, preview control, and match link', () => {
    const html = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(MatchSummaryCard, {
          match: engSaMatch,
          onSelectPreview: vi.fn(),
        }),
      ),
    );
    expect(html).toContain('ENG vs SA — Simulated T20');
    expect(html).toContain('Simulated');
    expect(html).toContain('22/1');
    expect(html).toContain('Feature here');
    expect(html).toContain('/matches/demo-2');
  });

  it('guards homepage preview switching, match-centre reset, admin, profile, and push controls', () => {
    const home = readFileSync(path.join(SRC_DIR, 'pages/HomePage.tsx'), 'utf8');
    const live = readFileSync(path.join(SRC_DIR, 'pages/LiveMatchPage.tsx'), 'utf8');
    const admin = readFileSync(path.join(SRC_DIR, 'pages/AdminPage.tsx'), 'utf8');
    const profile = readFileSync(path.join(SRC_DIR, 'pages/ProfilePage.tsx'), 'utf8');
    const pushCard = readFileSync(path.join(SRC_DIR, 'components/PushSubscriptionsCard.tsx'), 'utf8');

    expect(home).toContain('handleSelectPreview');
    expect(home).toContain('activeMatchIdRef.current !== requestedId');
    expect(live).toContain('key={matchId}');
    expect(live).toContain('/matches/demo-2');
    expect(admin).toContain('Select simulated match');
    expect(profile).toContain('demo-2');
    expect(pushCard).toContain('ENG vs SA');
  });
});
