import type { IncomingMessage } from 'node:http';

export interface ValidatedUpgradeParams {
  matchId: string;
  /** null means `since` was omitted (live-only mode). */
  since: bigint | null;
}

export type UpgradeValidationResult =
  | { ok: true; params: ValidatedUpgradeParams }
  | { ok: false; statusCode: number; message: string };

const MATCH_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const DIGITS_ONLY = /^\d+$/;
const MAX_SAFE_SEQ = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * Normalizes an origin string to scheme + host (no trailing slash) for strict comparison.
 */
function normalizeOrigin(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Validates browser `Origin` headers during WebSocket HTTP upgrade to prevent Cross-Site
 * WebSocket Hijacking (CSWSH):
 * - Missing `Origin` header is ALLOWED so native CLI/evaluator clients work cleanly.
 * - Present `Origin` header must either match an explicit entry in `allowedOrigins` OR
 *   match the request's own `Host` header (single-origin Nginx / Vite proxy deployment).
 * - Does not trust arbitrary X-Forwarded-For / X-Forwarded-Host headers.
 */
export function isOriginAllowed(
  req: IncomingMessage,
  allowedOrigins: readonly string[],
): boolean {
  const rawOrigin = req.headers.origin;
  if (rawOrigin === undefined) {
    return true;
  }
  if (typeof rawOrigin !== 'string' || rawOrigin.trim() === '') {
    return false;
  }
  const normalizedOrigin = normalizeOrigin(rawOrigin.trim());
  if (!normalizedOrigin) {
    return false;
  }

  for (const allowed of allowedOrigins) {
    const normAllowed = normalizeOrigin(allowed);
    if (normAllowed && normAllowed === normalizedOrigin) {
      return true;
    }
  }

  // Allow exact same-origin browser connections (e.g. single-origin EC2 Nginx / Vite proxy).
  const hostHeader = req.headers.host;
  if (typeof hostHeader === 'string' && hostHeader.trim() !== '') {
    try {
      const originHost = new URL(normalizedOrigin).host.toLowerCase();
      if (originHost === hostHeader.trim().toLowerCase()) {
        return true;
      }
    } catch {
      return false;
    }
  }

  return false;
}

/**
 * Strictly validates HTTP upgrade URLs for `/ws?matchId=<id>&since=<seq>`:
 * - Bounded URL length (prevents oversized header/query abuse).
 * - Exact `/ws` pathname.
 * - Rejects duplicate query parameters and unexpected keys.
 * - Enforces safe integer bounds on `since` when supplied.
 */
export function validateUpgradeRequest(
  req: IncomingMessage,
  options: { allowedOrigins: readonly string[]; maxUrlLength: number },
): UpgradeValidationResult {
  const rawUrl = req.url ?? '';
  if (!rawUrl || rawUrl.length > options.maxUrlLength) {
    return { ok: false, statusCode: 400, message: 'Invalid or oversized WebSocket URL' };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl, 'http://localhost');
  } catch {
    return { ok: false, statusCode: 400, message: 'Malformed WebSocket URL' };
  }

  if (parsedUrl.pathname !== '/ws') {
    return { ok: false, statusCode: 404, message: 'WebSocket endpoint not found' };
  }

  if (!isOriginAllowed(req, options.allowedOrigins)) {
    return { ok: false, statusCode: 403, message: 'WebSocket origin not allowed' };
  }

  const seenKeys = new Set<string>();
  for (const key of parsedUrl.searchParams.keys()) {
    if (seenKeys.has(key)) {
      return { ok: false, statusCode: 400, message: `Duplicate query parameter "${key}"` };
    }
    if (key !== 'matchId' && key !== 'since') {
      return { ok: false, statusCode: 400, message: `Unsupported query parameter "${key}"` };
    }
    seenKeys.add(key);
  }

  const matchId = parsedUrl.searchParams.get('matchId');
  if (!matchId || !MATCH_ID_PATTERN.test(matchId)) {
    return { ok: false, statusCode: 400, message: 'Invalid or missing matchId parameter' };
  }

  let since: bigint | null = null;
  if (parsedUrl.searchParams.has('since')) {
    const rawSince = parsedUrl.searchParams.get('since') ?? '';
    if (!DIGITS_ONLY.test(rawSince)) {
      return { ok: false, statusCode: 400, message: 'Parameter "since" must be a non-negative integer' };
    }
    const parsedSince = BigInt(rawSince);
    if (parsedSince > MAX_SAFE_SEQ) {
      return { ok: false, statusCode: 400, message: 'Parameter "since" exceeds safe integer range' };
    }
    since = parsedSince;
  }

  return { ok: true, params: { matchId, since } };
}
