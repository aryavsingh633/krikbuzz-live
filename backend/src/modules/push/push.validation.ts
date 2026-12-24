import { isIP } from 'node:net';
import { AppError } from '../../utils/errors.js';
import { isPlainObject } from '../../utils/validators.js';
import type { PushSubscriptionInput } from './push.types.js';

const MAX_ENDPOINT_LENGTH = 2_048;
const BASE64URL_REGEX = /^[A-Za-z0-9_-]+={0,2}$/;

// Explicit allowlist of legitimate browser Web Push service hostnames/suffixes (SSRF protection).
const ALLOWED_EXACT_HOSTS = new Set([
  'fcm.googleapis.com',
  'android.googleapis.com',
  'updates.push.services.mozilla.com',
  'updates-autopush.stage.mozaws.net',
  'web.push.apple.com',
]);

const ALLOWED_HOST_SUFFIXES = [
  '.push.apple.com',
  '.notify.windows.com',
  '.push.services.mozilla.com',
];

function isPrivateOrLocalHostname(host: string): boolean {
  const lower = host.toLowerCase();
  if (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal') ||
    lower === 'metadata.google.internal'
  ) {
    return true;
  }
  if (isIP(lower) !== 0) return true; // Reject ALL raw IP literals (IPv4/IPv6 private, loopback, metadata).
  return false;
}

export function isAllowedPushEndpointHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (!host || isPrivateOrLocalHostname(host)) return false;
  if (ALLOWED_EXACT_HOSTS.has(host)) return true;
  return ALLOWED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

/**
 * Strictly validates a browser push endpoint URL to prevent SSRF:
 * - HTTPS only, no embedded credentials, only default port (443 or empty).
 * - Rejects IP literals, localhost, private networks, link-local, and cloud metadata endpoints.
 * - Requires hostname match against the explicit browser push-provider allowlist.
 */
export function validatePushEndpoint(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new AppError(400, 'Push endpoint must be a string', 'INVALID_PUSH_ENDPOINT');
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_ENDPOINT_LENGTH) {
    throw new AppError(
      400,
      `Push endpoint must be between 1 and ${MAX_ENDPOINT_LENGTH} characters`,
      'INVALID_PUSH_ENDPOINT',
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AppError(400, 'Push endpoint must be a valid URL', 'INVALID_PUSH_ENDPOINT');
  }
  if (parsed.protocol !== 'https:') {
    throw new AppError(400, 'Push endpoint must use HTTPS', 'INVALID_PUSH_ENDPOINT');
  }
  if (parsed.username || parsed.password) {
    throw new AppError(
      400,
      'Push endpoint must not include embedded credentials',
      'INVALID_PUSH_ENDPOINT',
    );
  }
  if (parsed.port !== '' && parsed.port !== '443') {
    throw new AppError(
      400,
      'Push endpoint must use the standard HTTPS port (443)',
      'INVALID_PUSH_ENDPOINT',
    );
  }
  if (!isAllowedPushEndpointHost(parsed.hostname)) {
    throw new AppError(
      400,
      'Push endpoint host is not an approved browser push service',
      'UNSUPPORTED_PUSH_PROVIDER',
    );
  }
  return parsed.toString();
}

/** Returns ONLY the origin (never the secret path token) for safe API/log display. */
export function extractEndpointOrigin(endpoint: string): string {
  try {
    return new URL(endpoint).origin;
  } catch {
    return 'unknown';
  }
}

function validateBase64UrlKey(raw: unknown, name: string, minLen: number, maxLen: number): string {
  if (typeof raw !== 'string') {
    throw new AppError(400, `Subscription key "${name}" must be a string`, 'INVALID_PUSH_KEY');
  }
  const trimmed = raw.trim();
  if (trimmed.length < minLen || trimmed.length > maxLen || !BASE64URL_REGEX.test(trimmed)) {
    throw new AppError(
      400,
      `Subscription key "${name}" is malformed or invalid length`,
      'INVALID_PUSH_KEY',
    );
  }
  return trimmed;
}

function sanitizeDeviceLabel(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') return undefined;
  let cleaned = '';
  for (let i = 0; i < raw.length && cleaned.length < 160; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) cleaned += raw[i];
  }
  const out = cleaned.trim();
  return out.length > 0 ? out : undefined;
}

/** Validates relative internal match navigation paths to prevent open redirects or XSS URIs. */
export function isSafeMatchNavigationPath(url: unknown): boolean {
  if (typeof url !== 'string' || url.length < 10 || url.length > 128) return false;
  if (!url.startsWith('/matches/') || url.startsWith('//')) return false;
  if (url.includes('..') || url.includes('\\') || url.includes('?') || url.includes('#')) return false;
  return /^\/matches\/[A-Za-z0-9_-]{1,64}$/.test(url);
}

/** Runtime validator for POST /api/push/subscriptions body. */
export function validatePushSubscriptionBody(body: unknown): PushSubscriptionInput {
  if (!isPlainObject(body)) {
    throw new AppError(400, 'Request body must be a JSON object', 'VALIDATION_ERROR');
  }
  const allowedTop = new Set(['endpoint', 'keys', 'userAgent', 'matchIds']);
  for (const k of Object.keys(body)) {
    if (!allowedTop.has(k)) {
      throw new AppError(400, `Unexpected field "${k}"`, 'VALIDATION_ERROR');
    }
  }

  const endpoint = validatePushEndpoint(body.endpoint);
  if (!isPlainObject(body.keys)) {
    throw new AppError(400, 'Subscription keys object is required', 'INVALID_PUSH_KEY');
  }
  const p256dh = validateBase64UrlKey(body.keys.p256dh, 'p256dh', 60, 140);
  const auth = validateBase64UrlKey(body.keys.auth, 'auth', 16, 48);

  let matchIds: string[] | undefined;
  if (body.matchIds !== undefined) {
    if (!Array.isArray(body.matchIds) || body.matchIds.length > 20) {
      throw new AppError(400, 'matchIds must be an array of at most 20 match IDs', 'VALIDATION_ERROR');
    }
    matchIds = [];
    for (const id of body.matchIds) {
      if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id.trim())) {
        throw new AppError(400, 'Invalid match ID in matchIds', 'VALIDATION_ERROR');
      }
      matchIds.push(id.trim());
    }
    matchIds = [...new Set(matchIds)];
  }

  return {
    endpoint,
    keys: { p256dh, auth },
    userAgent: sanitizeDeviceLabel(body.userAgent),
    matchIds,
  };
}

/** Runtime validator for PATCH /api/push/subscriptions/:id/preferences body. */
export function validatePushPreferenceBody(body: unknown): { matchId: string; enabled: boolean } {
  if (!isPlainObject(body)) {
    throw new AppError(400, 'Request body must be a JSON object', 'VALIDATION_ERROR');
  }
  const allowed = new Set(['matchId', 'enabled']);
  for (const k of Object.keys(body)) {
    if (!allowed.has(k)) {
      throw new AppError(400, `Unexpected field "${k}"`, 'VALIDATION_ERROR');
    }
  }
  if (typeof body.matchId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(body.matchId.trim())) {
    throw new AppError(400, 'matchId must be a valid match identifier', 'VALIDATION_ERROR');
  }
  if (typeof body.enabled !== 'boolean') {
    throw new AppError(400, 'enabled must be a boolean', 'VALIDATION_ERROR');
  }
  return { matchId: body.matchId.trim(), enabled: body.enabled };
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function validateSubscriptionIdParam(raw: unknown): string {
  if (typeof raw !== 'string' || !UUID_REGEX.test(raw.trim())) {
    throw new AppError(400, 'Invalid subscription ID', 'INVALID_SUBSCRIPTION_ID');
  }
  return raw.trim();
}
