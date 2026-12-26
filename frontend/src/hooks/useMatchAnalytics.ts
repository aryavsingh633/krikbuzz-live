import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchMatchAnalyticsRequest } from '../api/matches';
import type { MatchAnalyticsDto } from '../types/realtime';

/**
 * Pure monotonic freshness guard preventing older analytics responses from replacing
 * a newer snapshot for the same match cycle.
 */
export function shouldApplyAnalyticsSnapshot(
  current: MatchAnalyticsDto | null,
  incoming: MatchAnalyticsDto,
  expectedMatchId: string,
  expectedCycle: number | undefined,
): boolean {
  if (incoming.matchId !== expectedMatchId) return false;
  if (expectedCycle !== undefined && incoming.cycleNumber !== expectedCycle) return false;
  if (!current) return true;
  if (current.matchId !== incoming.matchId) return true;
  if (current.cycleNumber !== incoming.cycleNumber) return true;
  return incoming.lastIncludedSeq >= current.lastIncludedSeq;
}

export interface UseMatchAnalyticsOptions {
  matchId: string;
  /** Undefined selects the active/current cycle on the backend. */
  selectedCycle: number | undefined;
  /** Current live cycle number from `useMatchStream` (triggers refresh on cycle rollover). */
  liveCycleNumber: number | null;
  /** Current live innings number (triggers refresh on innings transition). */
  liveInningsNumber: number | null;
  /** Current legal balls count — refreshes cleanly on over completion (multiple of 6). */
  liveLegalBalls: number | null;
  /** Current match status — stops periodic refresh once completed. */
  matchStatus: 'LIVE' | 'COMPLETED' | null;
  /** Whether the user is currently viewing the Stats tab (enables throttled 15s live refresh). */
  statsTabActive: boolean;
  /** Whether browser is online — suppresses repeated failing requests when offline. */
  isOnline: boolean;
}

export interface UseMatchAnalyticsResult {
  data: MatchAnalyticsDto | null;
  loading: boolean;
  error: string | null;
  isStaleOffline: boolean;
  refresh: () => void;
}

const STATS_TAB_THROTTLE_MS = 15_000;

/**
 * Centralized, deduplicated analytics state shared across ScoreboardHeader, ScorecardPanel,
 * and StatsPanel:
 * - Zero extra WebSocket connections.
 * - Cancels/ignores obsolete requests across match or cycle switches.
 * - Never polls completed historical cycles.
 * - Keeps last valid in-memory data marked stale when offline instead of wiping UI or hammering HTTP.
 */
export function useMatchAnalytics({
  matchId,
  selectedCycle,
  liveCycleNumber,
  liveInningsNumber,
  liveLegalBalls,
  matchStatus,
  statsTabActive,
  isOnline,
}: UseMatchAnalyticsOptions): UseMatchAnalyticsResult {
  const [data, setData] = useState<MatchAnalyticsDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dataRef = useRef<MatchAnalyticsDto | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const inFlightKeyRef = useRef<string | null>(null);
  const requestIdRef = useRef(0);
  dataRef.current = data;

  const isViewingHistorical =
    selectedCycle !== undefined &&
    liveCycleNumber !== null &&
    selectedCycle !== liveCycleNumber;

  const fetchAnalytics = useCallback(
    async (force = false) => {
      if (!isOnline) {
        setLoading(false);
        return;
      }
      const key = `${matchId}:${selectedCycle ?? 'current'}`;
      if (!force && inFlightKeyRef.current === key) {
        // Deduplicate concurrent identical requests.
        return;
      }
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      inFlightKeyRef.current = key;
      const reqId = requestIdRef.current + 1;
      requestIdRef.current = reqId;
      setLoading(true);
      setError(null);

      try {
        const res = await fetchMatchAnalyticsRequest(
          matchId,
          selectedCycle,
          undefined,
          controller.signal,
        );
        if (controller.signal.aborted || reqId !== requestIdRef.current) return;
        if (shouldApplyAnalyticsSnapshot(dataRef.current, res, matchId, selectedCycle)) {
          dataRef.current = res;
          setData(res);
        }
      } catch (err) {
        if (controller.signal.aborted || reqId !== requestIdRef.current) return;
        setError(err instanceof Error ? err.message : 'Unable to load match analytics');
      } finally {
        if (inFlightKeyRef.current === key) {
          inFlightKeyRef.current = null;
        }
        if (!controller.signal.aborted && reqId === requestIdRef.current) {
          setLoading(false);
        }
      }
    },
    [matchId, selectedCycle, isOnline],
  );

  // Clear stale match/cycle data when matchId or selectedCycle changes.
  useEffect(() => {
    requestIdRef.current += 1;
    abortRef.current?.abort();
    inFlightKeyRef.current = null;
    dataRef.current = null;
    setData(null);
    setError(null);
    if (isOnline) {
      void fetchAnalytics(true);
    }
    return () => {
      abortRef.current?.abort();
    };
  }, [matchId, selectedCycle, isOnline, fetchAnalytics]);

  // Trigger refresh on meaningful current-cycle events (over completion, innings change, rollover).
  const completedOverBucket =
    liveLegalBalls !== null && liveLegalBalls > 0 ? Math.floor(liveLegalBalls / 6) : 0;
  const lastEventKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!isOnline || isViewingHistorical || liveCycleNumber === null) return;
    const eventKey = `${matchId}:${liveCycleNumber}:${liveInningsNumber ?? 0}:${completedOverBucket}:${matchStatus ?? ''}`;
    if (lastEventKeyRef.current === null) {
      lastEventKeyRef.current = eventKey;
      return;
    }
    if (lastEventKeyRef.current !== eventKey) {
      lastEventKeyRef.current = eventKey;
      void fetchAnalytics(false);
    }
  }, [
    matchId,
    liveCycleNumber,
    liveInningsNumber,
    completedOverBucket,
    matchStatus,
    isOnline,
    isViewingHistorical,
    fetchAnalytics,
  ]);

  // Modest throttled refresh strictly while Stats tab is active on a live current cycle.
  useEffect(() => {
    if (!statsTabActive || !isOnline || isViewingHistorical || matchStatus !== 'LIVE') {
      return undefined;
    }
    const timer = window.setInterval(() => {
      void fetchAnalytics(false);
    }, STATS_TAB_THROTTLE_MS);
    return () => window.clearInterval(timer);
  }, [statsTabActive, isOnline, isViewingHistorical, matchStatus, fetchAnalytics]);

  return {
    data,
    loading,
    error,
    isStaleOffline: !isOnline && data !== null,
    refresh: () => void fetchAnalytics(true),
  };
}
