import * as webpush from 'web-push';
import { isAllowedPushEndpointHost } from './push.validation.js';
import type { PushSender, PushSendResult, PushSendTarget, WicketPushPayload } from './push.types.js';

export interface WebPushSenderConfig {
  readonly vapidPublicKey: string;
  readonly vapidPrivateKey: string;
  readonly vapidSubject: string;
}

function parseRetryAfterMs(headers: Record<string, string | string[] | undefined> | undefined): number | null {
  if (!headers) return null;
  const raw = headers['retry-after'] ?? headers['Retry-After'];
  const val = Array.isArray(raw) ? raw[0] : raw;
  if (!val) return null;
  const secs = Number(val.trim());
  if (Number.isFinite(secs) && secs >= 0) {
    return Math.min(120_000, Math.max(1_000, Math.round(secs * 1_000)));
  }
  const dateMs = Date.parse(val);
  if (!Number.isNaN(dateMs)) {
    return Math.min(120_000, Math.max(1_000, dateMs - Date.now()));
  }
  return null;
}

/**
 * Production Web Push sender built on the official `web-push` library using VAPID auth.
 * - Re-validates push host against the SSRF allowlist immediately before outbound send.
 * - Uses strict request timeout and never logs raw push endpoints or subscription secrets.
 */
export function createWebPushSender(config: WebPushSenderConfig): PushSender {
  webpush.setVapidDetails(config.vapidSubject, config.vapidPublicKey, config.vapidPrivateKey);

  return {
    async send(
      target: PushSendTarget,
      payload: WicketPushPayload,
      ttlSeconds: number,
      timeoutMs: number,
    ): Promise<PushSendResult> {
      try {
        const parsed = new URL(target.endpoint);
        if (parsed.protocol !== 'https:' || !isAllowedPushEndpointHost(parsed.hostname)) {
          return {
            ok: false,
            statusCode: null,
            retryAfterMs: null,
            errorCode: 'SSRF_BLOCKED_HOST',
            subscriptionExpired: false,
            permanent: true,
          };
        }
      } catch {
        return {
          ok: false,
          statusCode: null,
          retryAfterMs: null,
          errorCode: 'INVALID_ENDPOINT',
          subscriptionExpired: false,
          permanent: true,
        };
      }

      try {
        const res = await webpush.sendNotification(
          {
            endpoint: target.endpoint,
            keys: { p256dh: target.p256dh, auth: target.auth },
          },
          JSON.stringify(payload),
          {
            TTL: Math.max(30, Math.min(3_600, ttlSeconds)),
            timeout: Math.max(1_000, Math.min(30_000, timeoutMs)),
            urgency: 'high',
          },
        );
        return {
          ok: true,
          statusCode: res.statusCode ?? 201,
          retryAfterMs: null,
          errorCode: null,
          subscriptionExpired: false,
          permanent: false,
        };
      } catch (err) {
        const wpErr = err as {
          statusCode?: number;
          headers?: Record<string, string | string[] | undefined>;
          code?: string;
        };
        const status = typeof wpErr.statusCode === 'number' ? wpErr.statusCode : null;
        if (status === 404 || status === 410) {
          return {
            ok: false,
            statusCode: status,
            retryAfterMs: null,
            errorCode: `HTTP_${status}_EXPIRED`,
            subscriptionExpired: true,
            permanent: true,
          };
        }
        if (status === 429) {
          return {
            ok: false,
            statusCode: 429,
            retryAfterMs: parseRetryAfterMs(wpErr.headers) ?? 15_000,
            errorCode: 'HTTP_429_RATE_LIMITED',
            subscriptionExpired: false,
            permanent: false,
          };
        }
        if (status !== null && status >= 400 && status < 500) {
          return {
            ok: false,
            statusCode: status,
            retryAfterMs: null,
            errorCode: `HTTP_${status}_CLIENT_ERROR`,
            subscriptionExpired: false,
            permanent: true,
          };
        }
        return {
          ok: false,
          statusCode: status,
          retryAfterMs: null,
          errorCode: wpErr.code ? String(wpErr.code).slice(0, 64) : status ? `HTTP_${status}` : 'NETWORK_ERROR',
          subscriptionExpired: false,
          permanent: false,
        };
      }
    },
  };
}
