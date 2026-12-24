import type { MatchScorecard, MatchSummary } from '../types/realtime';

/**
 * Pure, framework-free PWA helpers mirroring `frontend/public/sw.js` cache eligibility,
 * snapshot validation, connectivity classification, and install-prompt state handling so
 * Vitest can exercise every edge case deterministically in Node without external packages.
 */

export const SHELL_CACHE_PREFIX = 'krikbuzz-shell-';
export const SCORECARD_CACHE_PREFIX = 'krikbuzz-scorecards-';
export const SCORECARD_CACHE_NAME = 'krikbuzz-scorecards-v1';
export const SYNCED_AT_HEADER = 'X-Krikbuzz-Synced-At';
export const CACHE_SOURCE_HEADER = 'X-Krikbuzz-Cache-Source';
export const MAX_CACHED_SCORECARDS = 10;

const PUBLIC_MATCH_ID_RE = /^\/api\/matches\/([A-Za-z0-9_-]{1,64})\/scorecard$/;

export type PublicApiCacheKind = 'matches' | 'scorecard' | null;

export type ConnectivityState =
  | 'online-live'
  | 'network-offline'
  | 'backend-unavailable'
  | 'ws-disconnected'
  | 'reconnecting';

export function isDevOrInternalPath(url: URL): boolean {
  const p = url.pathname;
  if (
    p === '/sw.js' ||
    p === '/precache-manifest.json' ||
    p.startsWith('/@vite') ||
    p.startsWith('/@fs') ||
    p.startsWith('/@react-refresh') ||
    p.startsWith('/node_modules/') ||
    p.startsWith('/src/')
  ) {
    return true;
  }
  return (
    url.searchParams.has('t') ||
    url.searchParams.has('import') ||
    url.searchParams.has('direct')
  );
}

/**
 * Returns `'matches'` or `'scorecard'` strictly for unauthenticated, query-free public GET URLs.
 * Every private/mutating route (`/api/auth/*`, `/api/push/*`, `/predictions`, `/chat`, `/ask`,
 * `/simulate`, `/leaderboard`, `/balls`, etc.) returns `null`.
 */
export function classifyPublicApiCacheTarget(
  method: string,
  rawUrl: string,
  origin: string,
  hasAuthorizationHeader: boolean,
): PublicApiCacheKind {
  if (method.toUpperCase() !== 'GET') return null;
  if (hasAuthorizationHeader) return null;
  let url: URL;
  try {
    url = new URL(rawUrl, origin);
  } catch {
    return null;
  }
  if (url.origin !== origin) return null;
  if (isDevOrInternalPath(url)) return null;
  if (url.search) return null;
  if (url.pathname === '/api/matches') return 'matches';
  if (PUBLIC_MATCH_ID_RE.test(url.pathname)) return 'scorecard';
  return null;
}

export function isValidPrecacheManifest(data: unknown): data is { version: string; assets: string[] } {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  const obj = data as Record<string, unknown>;
  if (typeof obj.version !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(obj.version)) {
    return false;
  }
  if (!Array.isArray(obj.assets) || obj.assets.length === 0) return false;
  return obj.assets.every(
    (entry) =>
      typeof entry === 'string' &&
      entry.startsWith('/') &&
      !entry.startsWith('//') &&
      !entry.includes('..') &&
      !entry.startsWith('/api/'),
  );
}

export function isValidMatchSummary(value: unknown): value is MatchSummary {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const m = value as Record<string, unknown>;
  return (
    typeof m.id === 'string' &&
    typeof m.cycleNumber === 'number' &&
    Number.isFinite(m.cycleNumber) &&
    typeof m.lastSeq === 'number' &&
    Number.isFinite(m.lastSeq)
  );
}

export function isValidScorecardPayload(value: unknown): value is MatchScorecard {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const s = value as Record<string, unknown>;
  return (
    typeof s.matchId === 'string' &&
    typeof s.cycleNumber === 'number' &&
    Number.isFinite(s.cycleNumber) &&
    typeof s.lastSeq === 'number' &&
    Number.isFinite(s.lastSeq) &&
    Array.isArray(s.innings)
  );
}

/**
 * Ensures older cached or delayed responses never overwrite a newer cycleNumber / lastSeq.
 */
export function isNewerOrEqualScorecard(
  cached: Pick<MatchScorecard, 'cycleNumber' | 'lastSeq'> | null,
  incoming: Pick<MatchScorecard, 'cycleNumber' | 'lastSeq'>,
): boolean {
  if (!cached) return true;
  if (incoming.cycleNumber > cached.cycleNumber) return true;
  if (incoming.cycleNumber < cached.cycleNumber) return false;
  return incoming.lastSeq >= cached.lastSeq;
}

/**
 * Computes which Cache Storage keys activate() should delete: only obsolete `krikbuzz-shell-*`
 * and superseded `krikbuzz-scorecards-*` caches. Unrelated app caches are strictly preserved.
 */
export function selectObsoleteCacheKeys(
  allKeys: ReadonlyArray<string>,
  activeShellCacheName: string,
  activeScorecardCacheName: string = SCORECARD_CACHE_NAME,
): string[] {
  return allKeys.filter((key) => {
    if (key.startsWith(SHELL_CACHE_PREFIX) && key !== activeShellCacheName) return true;
    if (key.startsWith(SCORECARD_CACHE_PREFIX) && key !== activeScorecardCacheName) return true;
    return false;
  });
}

/**
 * Distinguishes browser-offline, backend-unavailable, WS-disconnected, reconnecting, and live states.
 */
export function classifyConnectivity(
  isOnline: boolean,
  wsStatus: 'connecting' | 'live' | 'reconnecting' | 'offline' | 'error',
  hasMatchData: boolean,
): ConnectivityState {
  if (!isOnline || wsStatus === 'offline') return 'network-offline';
  if (wsStatus === 'live') return 'online-live';
  if (wsStatus === 'reconnecting' || wsStatus === 'connecting') return 'reconnecting';
  return hasMatchData ? 'ws-disconnected' : 'backend-unavailable';
}

export type AskAvailabilityReason =
  | 'available'
  | 'browser-offline'
  | 'backend-unavailable'
  | 'ws-disconnected-http-ok';

export interface AskAvailability {
  canUseVoice: boolean;
  canSubmitAsk: boolean;
  reason: AskAvailabilityReason;
  message: string | null;
}

/**
 * Determines whether Voice input and Ask submission should be enabled:
 * - Disables both when the browser is offline (`!isOnline` or `streamStatus === 'offline'`).
 * - Disables both when HTTP backend data is unavailable (`isFromCache === true` or
 *   `streamStatus === 'error'` without a live snapshot).
 * - Keeps Ask & Voice usable when ONLY WebSocket connectivity dropped/is reconnecting while
 *   the HTTP backend remains reachable.
 */
export function getAskAvailability(params: {
  isOnline: boolean;
  streamStatus?: 'connecting' | 'live' | 'reconnecting' | 'offline' | 'error';
  isFromCache?: boolean;
  hasMatchData?: boolean;
}): AskAvailability {
  const { isOnline, streamStatus, isFromCache = false, hasMatchData = true } = params;

  if (!isOnline || streamStatus === 'offline') {
    return {
      canUseVoice: false,
      canSubmitAsk: false,
      reason: 'browser-offline',
      message: 'You are offline. Voice input and Ask the Match are disabled until you reconnect.',
    };
  }

  if (isFromCache || (streamStatus === 'error' && !hasMatchData)) {
    return {
      canUseVoice: false,
      canSubmitAsk: false,
      reason: 'backend-unavailable',
      message:
        'Backend unavailable. Voice input and Ask the Match are disabled until the server reconnects.',
    };
  }

  if (streamStatus === 'error' || streamStatus === 'reconnecting') {
    return {
      canUseVoice: true,
      canSubmitAsk: true,
      reason: 'ws-disconnected-http-ok',
      message:
        'Live stream is reconnecting, but Ask the Match can still query the backend over HTTP.',
    };
  }

  return {
    canUseVoice: true,
    canSubmitAsk: true,
    reason: 'available',
    message: null,
  };
}

export function formatSyncedAt(iso: string | null | undefined): string {
  if (!iso) return 'Unknown time';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'Unknown time';
  return date.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function isStandaloneDisplayMode(): boolean {
  if (typeof window === 'undefined') return false;
  const nav = window.navigator as Navigator & { standalone?: boolean };
  if (nav.standalone === true) return true;
  if (typeof window.matchMedia === 'function') {
    return (
      window.matchMedia('(display-mode: standalone)').matches ||
      window.matchMedia('(display-mode: fullscreen)').matches
    );
  }
  return false;
}

export function isIosSafariLikely(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent;
  const isIos = /iPad|iPhone|iPod/.test(ua);
  const isWebKit = /WebKit/.test(ua);
  const isOtherIosBrowser = /CriOS|FxiOS|OPiOS|EdgiOS/.test(ua);
  return isIos && isWebKit && !isOtherIosBrowser;
}
