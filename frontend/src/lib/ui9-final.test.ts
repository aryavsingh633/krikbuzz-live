import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { ChunkErrorBoundary } from '../components/ChunkErrorBoundary';

const SRC_DIR = path.resolve(__dirname, '..');

function renderBoundaryState(error: unknown, sectionLabel?: string): string {
  const instance = new ChunkErrorBoundary({
    sectionLabel,
    children: createElement('div', { children: 'Loaded' }),
  });
  instance.state = ChunkErrorBoundary.getDerivedStateFromError(error);
  return renderToStaticMarkup(instance.render() as React.ReactElement);
}

describe('Phase UI-9 — ChunkErrorBoundary honest recovery actions', () => {
  it('omits misleading Try again button on dynamic import failures and keeps Reload page', () => {
    const html = renderBoundaryState(
      new TypeError('Failed to fetch dynamically imported module: /assets/StatsPanel.js'),
      'Match Stats',
    );
    expect(html).toContain('Unable to load Match Stats');
    expect(html).toContain('Reload page');
    expect(html).not.toContain('Try again');
  });

  it('keeps both Try again and Reload page for non-chunk render errors', () => {
    const html = renderBoundaryState(new Error('Unexpected null reference'), 'Scorecard');
    expect(html).toContain('Unable to load Scorecard');
    expect(html).toContain('Try again');
    expect(html).toContain('Reload page');
  });
});

describe('Phase UI-9 — Scoreboard replay/snapshot flash prevention', () => {
  it('suppresses scorePop when no live ball arrived or match.lastSeq is within replay watermark', () => {
    const scoreboard = readFileSync(path.join(SRC_DIR, 'components/ScoreboardHeader.tsx'), 'utf8');
    expect(scoreboard).toContain('latestBall === null');
    expect(scoreboard).toContain('match.lastSeq <= replayThroughSeq');
  });
});

describe('Phase UI-9 — Service worker security & cache boundaries', () => {
  it('never caches private API endpoints or analytics responses in sw.js', () => {
    const sw = readFileSync(path.join(SRC_DIR, '../public/sw.js'), 'utf8');
    // Extract classifyPublicApiPath function body to verify exact allowlist
    const match = sw.match(/function classifyPublicApiPath\(url\) \{[\s\S]*?\n\}/);
    expect(match).not.toBeNull();
    const body = match![0];
    expect(body).toContain("'/api/matches'");
    expect(body).toContain('PUBLIC_MATCH_ID_RE');
    expect(body).not.toContain('/auth');
    expect(body).not.toContain('/analytics');
    expect(body).not.toContain('/predictions');
    expect(body).not.toContain('/chat');
    expect(body).not.toContain('/ask');
    expect(body).not.toContain('/leaderboard');
    expect(body).not.toContain('/push');
  });
});

describe('Live scorecard auto-refresh wiring', () => {
  it('passes lastAppliedSeq into ScorecardPanel and debounces silent live refreshes', () => {
    const livePage = readFileSync(path.join(SRC_DIR, 'pages/LiveMatchPage.tsx'), 'utf8');
    const scorecard = readFileSync(path.join(SRC_DIR, 'components/ScorecardPanel.tsx'), 'utf8');

    expect(livePage).toMatch(/<ScorecardPanel[\s\S]*?lastAppliedSeq=\{lastAppliedSeq\}/);
    expect(scorecard).toContain('LIVE_SCORECARD_DEBOUNCE_MS');
    expect(scorecard).toContain('loadScorecard({ silent: true })');
    expect(scorecard).toContain("wsStatus !== 'live'");
    expect(scorecard).toContain('lastAppliedSeq <= loaded.lastSeq');
    expect(scorecard).toContain('activeInn.strikerId');
    expect(scorecard).toContain('activeInn.nonStrikerId');
    expect(scorecard).toContain('activeInn.currentBowlerId');
    expect(scorecard).toContain('!b.isOut');
  });
});
