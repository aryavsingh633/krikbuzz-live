import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  BoundaryBreakdownBar,
  MomentumTrendList,
  OverRunsBarChart,
  PartnershipsView,
  PhaseBreakdownGrid,
  RunRateChart,
  RunsWormChart,
  WicketTimelineList,
} from '../components/AnalyticsCharts';
import { BallFeedPanel, filterBallsByType } from '../components/BallFeedPanel';
import { ScoreboardHeader } from '../components/ScoreboardHeader';
import { StatsPanel } from '../components/StatsPanel';
import { shouldApplyAnalyticsSnapshot } from '../hooks/useMatchAnalytics';
import type { BallEvent, MatchAnalyticsDto, MatchSummary } from '../types/realtime';
import { parseMatchTabId } from './match-ui';

function makeAnalytics(overrides: Partial<MatchAnalyticsDto> = {}): MatchAnalyticsDto {
  return {
    matchId: 'demo',
    title: 'India vs Australia (Simulated T20)',
    isSimulated: true,
    maxOvers: 20,
    cycleNumber: 5,
    cycleStatus: 'LIVE',
    isCurrentCycle: true,
    resultSummary: null,
    lastIncludedSeq: 120,
    snapshotAt: '2026-12-25T14:00:00.000Z',
    teamA: { code: 'IND', name: 'India' },
    teamB: { code: 'AUS', name: 'Australia' },
    availableCycles: [
      { cycleNumber: 5, status: 'LIVE', resultSummary: null },
      { cycleNumber: 4, status: 'COMPLETED', resultSummary: 'India won by 12 runs' },
    ],
    momentumFormula: 'rolling_3_over_run_rate = (windowRuns * 6) / windowLegalBalls',
    innings: [
      {
        inningsNumber: 1,
        status: 'COMPLETED',
        battingTeam: { code: 'IND', name: 'India' },
        bowlingTeam: { code: 'AUS', name: 'Australia' },
        summary: {
          runs: 162,
          wickets: 6,
          legalBalls: 120,
          remainingLegalBalls: 0,
          overs: '20.0',
          runRate: 8.1,
          target: null,
          runsRequired: null,
          requiredRunRate: null,
          extras: { total: 8, wides: 4, noBalls: 1, byes: 1, legByes: 2 },
          fours: 14,
          sixes: 6,
        },
        activeContext: { strikerId: null, nonStrikerId: null, currentBowlerId: null },
        didNotBat: [{ playerId: 'p9', name: 'J. Bumrah', battingOrder: 9 }],
        bowlerExtras: [{ playerId: 'b1', wides: 2, noBalls: 1 }],
        runsProgression: [
          { legalBalls: 0, overs: '0.0', runs: 0, wickets: 0, runRate: null, seq: null, wicketMarkers: [] },
          {
            legalBalls: 60,
            overs: '10.0',
            runs: 80,
            wickets: 2,
            runRate: 8.0,
            seq: 60,
            wicketMarkers: [
              { seq: 60, wicketNumber: 2, batterName: 'V. Kohli', wicketType: 'CAUGHT', overNotation: '10.0' },
            ],
          },
          { legalBalls: 120, overs: '20.0', runs: 162, wickets: 6, runRate: 8.1, seq: 120, wicketMarkers: [] },
        ],
        overs: [
          { overNumber: 1, totalRuns: 8, batterRuns: 7, extras: 1, wickets: 0, legalBalls: 6, fours: 1, sixes: 0, status: 'COMPLETED' },
          { overNumber: 2, totalRuns: 14, batterRuns: 14, extras: 0, wickets: 1, legalBalls: 4, fours: 1, sixes: 1, status: 'PARTIAL' },
        ],
        runRateProgression: [
          { overNumber: 1, overs: '1.0', legalBalls: 6, cumulativeRuns: 8, runRate: 8.0, requiredRunRate: null },
          { overNumber: 2, overs: '1.4', legalBalls: 10, cumulativeRuns: 22, runRate: 13.2, requiredRunRate: null },
        ],
        partnerships: [
          {
            order: 1,
            batterA: { playerId: 'p1', name: 'R. Sharma' },
            batterB: { playerId: 'p2', name: 'S. Gill' },
            runs: 48,
            legalBalls: 30,
            status: 'ACTIVE',
            startScore: 0,
            endScore: 48,
            wicketNumber: null,
            dismissedBatterName: null,
          },
        ],
        phases: [
          { phase: 'POWERPLAY', label: 'Powerplay', overRange: '1–6', runs: 52, wickets: 1, legalBalls: 36, overs: '6.0', runRate: 8.67, status: 'COMPLETED' },
        ],
        boundaries: { fours: 14, sixes: 6, boundaryRuns: 92, nonBoundaryRuns: 62, extrasTotal: 8, totalRuns: 162 },
        wickets: [
          {
            wicketNumber: 1,
            seq: 20,
            overNumber: 4,
            overNotation: '3.2',
            batterId: 'p2',
            batterName: 'S. Gill',
            bowlerId: 'b1',
            bowlerName: 'M. Starc',
            wicketType: 'BOWLED',
            dismissal: 'b M. Starc',
            bowlerCredited: true,
            scoreRunsAfter: 32,
            scoreWicketsAfter: 1,
          },
        ],
        momentum: [
          { overNumber: 1, windowStartOver: 1, windowEndOver: 1, windowRuns: 8, windowLegalBalls: 6, rollingRunRate: 8.0, wicketsInOver: 0 },
          { overNumber: 2, windowStartOver: 1, windowEndOver: 2, windowRuns: 22, windowLegalBalls: 10, rollingRunRate: 13.2, wicketsInOver: 1 },
        ],
      },
    ],
    ...overrides,
  };
}

function makeBall(overrides: Partial<BallEvent> = {}): BallEvent {
  return {
    type: 'ball',
    seq: 1,
    matchId: 'demo',
    cycleNumber: 5,
    innings: 1,
    over: 1,
    ballInOver: 1,
    deliveryIndexInOver: 1,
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
    batter: 'R. Sharma',
    nonStriker: 'S. Gill',
    bowler: 'M. Starc',
    dismissedPlayer: null,
    eventCode: '1',
    description: 'Single to cover',
    commentary: null,
    score: { runs: 1, wickets: 0, overs: '0.1', legalBalls: 1, runRate: 6 },
    createdAt: '2026-12-25T14:00:00.000Z',
    ...overrides,
  };
}

describe('Phase UI-4 — Analytics freshness, routing & filtering', () => {
  it('rejects stale analytics snapshots and preserves cycle isolation', () => {
    const current = makeAnalytics({ lastIncludedSeq: 120, cycleNumber: 5 });
    expect(
      shouldApplyAnalyticsSnapshot(current, makeAnalytics({ lastIncludedSeq: 110, cycleNumber: 5 }), 'demo', 5),
    ).toBe(false);
    expect(
      shouldApplyAnalyticsSnapshot(current, makeAnalytics({ lastIncludedSeq: 125, cycleNumber: 5 }), 'demo', 5),
    ).toBe(true);
    expect(
      shouldApplyAnalyticsSnapshot(current, makeAnalytics({ cycleNumber: 4, lastIncludedSeq: 90 }), 'demo', 5),
    ).toBe(false);
    expect(
      shouldApplyAnalyticsSnapshot(current, makeAnalytics({ cycleNumber: 4, lastIncludedSeq: 90 }), 'demo', 4),
    ).toBe(true);
    expect(parseMatchTabId('commentary')).toBe('commentary');
    expect(parseMatchTabId('stats')).toBe('stats');
    expect(parseMatchTabId('overview')).toBe('live');
    expect(parseMatchTabId('live')).toBe('live');
  });

  it('filters commentary strictly by persisted isBoundary and isWicket flags', () => {
    const balls = [
      makeBall({ seq: 1, eventCode: '4', isBoundary: true, battingRuns: 4, totalRuns: 4 }),
      makeBall({ seq: 2, eventCode: '4lb', isBoundary: false, extraType: 'LEG_BYE', totalRuns: 4 }),
      makeBall({ seq: 3, eventCode: 'W', isWicket: true }),
      makeBall({ seq: 4, eventCode: '1', totalRuns: 1 }),
    ];
    expect(filterBallsByType(balls, 'all')).toHaveLength(4);
    expect(filterBallsByType(balls, 'boundaries').map((b) => b.seq)).toEqual([1]);
    expect(filterBallsByType(balls, 'wickets').map((b) => b.seq)).toEqual([3]);
  });
});

describe('Phase UI-4 — Both-teams scoreboard, commentary & Stats charts', () => {
  it('shows yet-to-bat in 1st innings, completed 1st innings in chase, and active partnership', () => {
    const matchInn1: MatchSummary = {
      id: 'demo',
      title: 'India vs Australia (Simulated T20)',
      isSimulated: true,
      status: 'LIVE',
      lastSeq: 50,
      cycleNumber: 5,
      maxOvers: 20,
      resultSummary: null,
      teamA: { code: 'IND', name: 'India' },
      teamB: { code: 'AUS', name: 'Australia' },
      currentInnings: {
        inningsNumber: 1,
        battingTeam: 'IND',
        bowlingTeam: 'AUS',
        runs: 48,
        wickets: 0,
        overs: '5.0',
        legalBalls: 30,
        remainingLegalBalls: 90,
        runRate: 9.6,
        target: null,
        runsRequired: null,
        requiredRunRate: null,
        isFreeHit: false,
      },
    };
    const html1 = renderToStaticMarkup(
      createElement(ScoreboardHeader, {
        match: matchInn1,
        status: 'live',
        lastAppliedSeq: 50,
        analytics: makeAnalytics(),
        errorMessage: null,
        onRetry: () => undefined,
      }),
    );
    expect(html1).toContain('Yet to bat');
    expect(html1).toContain('Current Partnership:');
    expect(html1).toContain('48 (30b)');
    // Active live score (48/0) must NEVER be replaced by stale analytics score (162/6).
    expect(html1).toContain('48/0');
    expect(html1).not.toContain('162/6');

    const matchChase: MatchSummary = {
      ...matchInn1,
      currentInnings: {
        ...matchInn1.currentInnings!,
        inningsNumber: 2,
        battingTeam: 'AUS',
        bowlingTeam: 'IND',
        runs: 20,
        wickets: 1,
        overs: '2.0',
        legalBalls: 12,
        remainingLegalBalls: 108,
        runRate: 10,
        target: 163,
        runsRequired: 143,
        requiredRunRate: 7.94,
      },
    };
    const html2 = renderToStaticMarkup(
      createElement(ScoreboardHeader, {
        match: matchChase,
        status: 'live',
        lastAppliedSeq: 132,
        analytics: makeAnalytics(),
        errorMessage: null,
        onRetry: () => undefined,
      }),
    );
    expect(html2).toContain('162/6');
    expect(html2).toContain('20/1');
    expect(html2).toContain('Inn 1 Done');
  });

  it('renders dedicated BallFeedPanel with AI commentary badge and filter controls', () => {
    const html = renderToStaticMarkup(
      createElement(BallFeedPanel, {
        recentBalls: [makeBall({ seq: 9, commentary: 'Timed cleanly through extra cover.' })],
        commentaryMode: 'active',
      }),
    );
    expect(html).toContain('All deliveries');
    expect(html).toContain('Boundaries');
    expect(html).toContain('Wickets');
    expect(html).toContain('AI Commentary');
    expect(html).toContain('Timed cleanly through extra cover.');
    expect(html).toContain('Scoped to live buffer');
  });

  it('renders SVG analytics charts, empty states, and offline stale notice without win probability', () => {
    const data = makeAnalytics();
    const html = renderToStaticMarkup(
      createElement(StatsPanel, {
        analytics: data,
        loading: false,
        error: null,
        isStaleOffline: true,
        selectedCycle: 5,
        onSelectCycle: () => undefined,
        onRefresh: () => undefined,
        isOnline: false,
      }),
    );
    expect(html).toContain('Runs Progression (Worm)');
    expect(html).toContain('Over-by-Over Runs');
    expect(html).toContain('Run-Rate Comparison');
    expect(html).toContain('T20 Phase Breakdown');
    expect(html).toContain('Boundary &amp; Run Mix');
    expect(html).toContain('Partnerships');
    expect(html).toContain('Scoring Momentum (Rolling 3-Over Trend)');
    expect(html).toContain('NOT win probability');
    expect(html).toContain('Offline — showing last loaded in-memory analytics');
    expect(html).toContain('Wicket Timeline');
    expect(html).not.toMatch(/\bwin probability\s*[:=]\s*\d/i);

    // Empty chart dataset fallbacks
    expect(renderToStaticMarkup(createElement(RunsWormChart, { innings: [], maxOvers: 20 }))).toContain('No deliveries');
    expect(renderToStaticMarkup(createElement(OverRunsBarChart, { overs: [], teamCode: 'IND' }))).toContain('No overs');
    expect(renderToStaticMarkup(createElement(RunRateChart, { points: [], hasTarget: false }))).toContain('Run-rate trend');
    expect(renderToStaticMarkup(createElement(MomentumTrendList, { momentum: [] }))).toContain('Scoring trend');
    expect(renderToStaticMarkup(createElement(PartnershipsView, { partnerships: [] }))).toContain('No partnerships');
    expect(renderToStaticMarkup(createElement(PhaseBreakdownGrid, { phases: [] }))).toContain('No phases');
    expect(renderToStaticMarkup(createElement(WicketTimelineList, { wickets: [] }))).toContain('No wickets');
    expect(
      renderToStaticMarkup(
        createElement(BoundaryBreakdownBar, {
          boundaries: { fours: 0, sixes: 0, boundaryRuns: 0, nonBoundaryRuns: 0, extrasTotal: 0, totalRuns: 0 },
        }),
      ),
    ).toContain('Fours');
  });
});
