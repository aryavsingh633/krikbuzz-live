import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ChunkErrorBoundary, isDynamicImportError } from '../components/ChunkErrorBoundary';
import { isPostHandshakeLiveBall, shouldTriggerDeliveryFeedback } from './motion';

const SRC_DIR = path.resolve(__dirname, '..');

function readSrc(relPath: string): string {
  return readFileSync(path.join(SRC_DIR, relPath), 'utf8');
}

describe('Phase UI-8 — Sequential replay animation safeguards', () => {
  it('suppresses delivery celebration when replay balls arrive sequentially <= replayThroughSeq', () => {
    const replayWicket = {
      seq: 101,
      cycleNumber: 6,
      innings: 2,
      isWicket: true,
      isBoundary: false,
      battingRuns: 0,
    };

    // Sequential step (100 -> 101), but server handshake reported latestSeq = 105
    expect(
      shouldTriggerDeliveryFeedback({
        prevSeq: 100,
        ball: replayWicket,
        currentCycle: 6,
        currentInnings: 2,
        isLiveConnected: true,
        replayThroughSeq: 105,
      }),
    ).toBe('none');

    // Exact boundary seq === replayThroughSeq is still replay
    expect(
      shouldTriggerDeliveryFeedback({
        prevSeq: 104,
        ball: { ...replayWicket, seq: 105 },
        currentCycle: 6,
        currentInnings: 2,
        isLiveConnected: true,
        replayThroughSeq: 105,
      }),
    ).toBe('none');

    // First post-handshake live ball (105 -> 106) animates normally
    expect(
      shouldTriggerDeliveryFeedback({
        prevSeq: 105,
        ball: { ...replayWicket, seq: 106 },
        currentCycle: 6,
        currentInnings: 2,
        isLiveConnected: true,
        replayThroughSeq: 105,
      }),
    ).toBe('wicket');

    // Live four after watermark
    expect(
      shouldTriggerDeliveryFeedback({
        prevSeq: 106,
        ball: {
          seq: 107,
          cycleNumber: 6,
          innings: 2,
          isWicket: false,
          isBoundary: true,
          battingRuns: 4,
        },
        currentCycle: 6,
        currentInnings: 2,
        isLiveConnected: true,
        replayThroughSeq: 105,
      }),
    ).toBe('four');
  });

  it('guards feed entrance animation with isPostHandshakeLiveBall', () => {
    expect(isPostHandshakeLiveBall(null, 10, 0, true)).toBe(false);
    expect(isPostHandshakeLiveBall(100, 101, 105, true)).toBe(false);
    expect(isPostHandshakeLiveBall(104, 105, 105, true)).toBe(false);
    expect(isPostHandshakeLiveBall(105, 107, 105, true)).toBe(false);
    expect(isPostHandshakeLiveBall(105, 106, 105, false)).toBe(false);
    expect(isPostHandshakeLiveBall(105, 106, 105, true)).toBe(true);
  });

  it('wires server replay watermark from useMatchStream into ScoreboardHeader and BallFeedPanel', () => {
    const stream = readSrc('hooks/useMatchStream.ts');
    const scoreboard = readSrc('components/ScoreboardHeader.tsx');
    const feed = readSrc('components/BallFeedPanel.tsx');

    expect(stream).toContain('replayThroughSeq');
    expect(stream).toMatch(/setReplayThroughSeq\(\s*msg\.latestSeq/);
    expect(scoreboard).toContain('replayThroughSeq');
    expect(scoreboard).toContain('isReplayBall');
    expect(feed).toContain('isPostHandshakeLiveBall');
    expect(feed).toContain('replayThroughSeq');
  });
});

describe('Phase UI-8 — Route & panel code splitting and chunk error boundary', () => {
  it('classifies dynamic import failures accurately and renders healthy children via SSR', () => {
    expect(isDynamicImportError(new TypeError('Failed to fetch dynamically imported module'))).toBe(true);
    expect(isDynamicImportError(new Error('Loading chunk 42 failed.'))).toBe(true);
    expect(isDynamicImportError(new Error('Importing a module script failed.'))).toBe(true);
    expect(isDynamicImportError(new Error('Cannot read properties of undefined'))).toBe(false);
    expect(isDynamicImportError(null)).toBe(false);

    const html = renderToStaticMarkup(
      createElement(ChunkErrorBoundary, {
        sectionLabel: 'Scorecard',
        children: createElement('div', { children: 'Scorecard Ready' }),
      }),
    );
    expect(html).toContain('Scorecard Ready');

    const fallbackState = ChunkErrorBoundary.getDerivedStateFromError(
      new TypeError('Failed to fetch dynamically imported module: /assets/StatsPanel.js'),
    );
    expect(fallbackState.hasError).toBe(true);
    expect(fallbackState.isChunkError).toBe(true);
    expect(fallbackState.message).toMatch(/could not be downloaded/i);
  });

  it('keeps HomePage eager, lazy-loads secondary routes, and keeps RequireAdmin outside lazy components', () => {
    const app = readSrc('App.tsx');

    expect(app).toMatch(/import\s+\{\s*HomePage\s*\}\s+from\s+'\.\/pages\/HomePage'/);
    for (const page of [
      'LiveMatchPage',
      'LoginPage',
      'SignupPage',
      'ProfilePage',
      'AdminPage',
      'NotFoundPage',
    ]) {
      expect(app).toContain(`const ${page} = lazy(`);
    }

    expect(app).toContain('<ChunkErrorBoundary>');
    expect(app).toContain('<Suspense');
    expect(app).toMatch(/<RequireAuth>\s*<ProfilePage\s*\/>\s*<\/RequireAuth>/);
    expect(app).toMatch(/<RequireAdmin>\s*<AdminPage\s*\/>\s*<\/RequireAdmin>/);

    const protectedRoute = readSrc('components/ProtectedRoute.tsx');
    expect(protectedRoute).toContain("user?.role !== 'ADMIN'");
    expect(protectedRoute).toContain('Administrator access required');
  });

  it('lazily mounts secondary match panels on first visit with a single WebSocket stream', () => {
    const livePage = readSrc('pages/LiveMatchPage.tsx');

    for (const panel of [
      'ScorecardPanel',
      'BallFeedPanel',
      'StatsPanel',
      'PredictionPanel',
      'LeaderboardPanel',
      'ChatPanel',
      'AskMatchPanel',
    ]) {
      expect(livePage).toContain(`const ${panel} = lazy(`);
      // Rendered exactly once inside the page
      expect(livePage.match(new RegExp(`<${panel}\\b`, 'g'))?.length).toBe(1);
    }

    expect(livePage.match(/<InningsSummaryPanel\b/g)?.length).toBe(1);
    expect(livePage.match(/useMatchStream\(/g)?.length).toBe(1);
    expect(livePage).toContain('visitedTabs');
    expect(livePage).toContain('replayThroughSeq={replayThroughSeq}');
    expect(livePage).toContain('isLiveConnected={status === \'live\' && match.status === \'LIVE\' && !isFromCache}');
    expect(livePage).toContain('<ChunkErrorBoundary sectionLabel="Scorecard">');
  });
});

describe('Phase UI-8 — Accessibility and sticky-header focus safety', () => {
  it('makes the skip-link target programmatically focusable and sets scroll-padding-top', () => {
    const appShell = readSrc('components/AppShell.tsx');
    const css = readSrc('index.css');

    expect(appShell).toContain('href="#main-content"');
    expect(appShell).toMatch(/id="main-content"[\s\S]{0,80}tabIndex=\{-1\}/);
    expect(css).toContain('scroll-padding-top:');
    expect(css).toContain('prefers-reduced-motion: reduce');
  });

  it('preserves public-only caching and dynamic asset versioning inside vite.config.ts', () => {
    const viteCfg = readSrc('../vite.config.ts');
    expect(viteCfg).toContain('krikbuzzPrecacheManifestPlugin');
    expect(viteCfg).toContain('precache-manifest.json');
    expect(viteCfg).toContain('EMBEDDED_SHELL_VERSION');
    // Confirm chunkSizeWarningLimit was NOT raised to silence warnings
    expect(viteCfg).not.toContain('chunkSizeWarningLimit');
  });
});
