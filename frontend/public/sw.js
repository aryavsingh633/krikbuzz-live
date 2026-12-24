/* global self, URL */
/**
 * Krikbuzz Live — Native Service Worker (Phase 13.1 B1: Wicket Push Notifications).
 *
 * Designed as the single origin-root service worker so Phase 13.2 (B2 Offline Scorecard PWA)
 * can extend this file without registering a conflicting second service worker.
 *
 * Security guarantees:
 * - Does NOT cache authenticated API responses, JWTs, or private user data.
 * - Strictly validates inbound push payloads and restricts click navigation to safe
 *   same-origin `/matches/<id>` paths.
 * - Uses stable notification `tag` values to suppress visible duplicate alerts.
 */
'use strict';

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

function isSafeMatchPath(raw) {
  if (typeof raw !== 'string') return false;
  if (raw.length < 10 || raw.length > 128) return false;
  if (!raw.startsWith('/matches/') || raw.startsWith('//')) return false;
  if (raw.includes('..') || raw.includes('\\') || raw.includes('?') || raw.includes('#')) {
    return false;
  }
  return /^\/matches\/[A-Za-z0-9_-]{1,64}$/.test(raw);
}

function parsePushPayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.title !== 'string' || typeof raw.body !== 'string') return null;
  const title = raw.title.trim().slice(0, 100);
  const body = raw.body.trim().slice(0, 220);
  if (!title || !body) return null;
  const tag =
    typeof raw.tag === 'string' && raw.tag.trim().length > 0 && raw.tag.length <= 128
      ? raw.tag.trim()
      : 'krikbuzz-wicket';
  const safePath = isSafeMatchPath(raw.url) ? raw.url : '/matches/demo';
  return { title, body, tag, url: safePath };
}

self.addEventListener('push', (event) => {
  if (!event.data) return;
  let parsed;
  try {
    parsed = parsePushPayload(event.data.json());
  } catch {
    return;
  }
  if (!parsed) return;

  event.waitUntil(
    self.registration.showNotification(parsed.title, {
      body: parsed.body,
      tag: parsed.tag,
      renotify: false,
      data: { url: parsed.url },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const rawUrl = event.notification && event.notification.data ? event.notification.data.url : '';
  const safePath = isSafeMatchPath(rawUrl) ? rawUrl : '/matches/demo';
  const targetUrl = new URL(safePath, self.location.origin).href;

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        try {
          const clientUrl = new URL(client.url);
          if (clientUrl.origin === self.location.origin && clientUrl.pathname === safePath) {
            return client.focus();
          }
        } catch {
          // ignore malformed client URL
        }
      }
      for (const client of windowClients) {
        try {
          const clientUrl = new URL(client.url);
          if (clientUrl.origin === self.location.origin && typeof client.navigate === 'function') {
            return client.navigate(targetUrl).then((navigated) => (navigated ? navigated.focus() : undefined));
          }
        } catch {
          // ignore
        }
      }
      if (typeof self.clients.openWindow === 'function') {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    }),
  );
});
