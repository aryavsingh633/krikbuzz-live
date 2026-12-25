import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import type { PrismaClient } from '../generated/prisma/client.js';

describe('HTTP foundation routes', () => {
  let server: Server;
  let baseUrl: string;
  let appWithRoutesServer: Server;
  let appWithRoutesUrl: string;

  beforeAll(async () => {
    server = createServer(createApp());
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;

    appWithRoutesServer = createServer(
      createApp({
        prisma: {} as PrismaClient,
        env: {
          jwtSecret: 'header-test-secret-with-at-least-32-bytes-ok',
          jwtExpiresIn: '1h',
          jwtIssuer: 'krikbuzz-live',
          jwtAudience: 'krikbuzz-live-api',
          bcryptRounds: 4,
          trustProxy: false,
          authRateLimitWindowMs: 60_000,
          authRateLimitMaxIp: 100,
          authRateLimitMaxLoginAccount: 100,
          authMaxConcurrentBcrypt: 10,
          pushEnabled: false,
        },
      }),
    );
    await new Promise<void>((resolve) => {
      appWithRoutesServer.listen(0, '127.0.0.1', resolve);
    });
    appWithRoutesUrl = `http://127.0.0.1:${(appWithRoutesServer.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await Promise.all([
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
      new Promise<void>((resolve, reject) => {
        appWithRoutesServer.close((err) => (err ? reject(err) : resolve()));
      }),
    ]);
  });

  it('GET /api/health returns HTTP 200 and exactly {"status":"ok"}', async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');

    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toStrictEqual({ status: 'ok' });
    expect(Object.keys(body)).toStrictEqual(['status']);
  });

  it('sets baseline HTTP security headers, hides X-Powered-By, and omits HSTS on HTTP', async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    expect(res.headers.get('x-powered-by')).toBeNull();
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
    expect(res.headers.get('strict-transport-security')).toBeNull();
  });

  it('sets Cache-Control: no-store on auth, predictions, and push routes', async () => {
    const [authRes, predRes, pushRes] = await Promise.all([
      fetch(`${appWithRoutesUrl}/api/auth/me`),
      fetch(`${appWithRoutesUrl}/api/matches/demo/predictions/me`),
      fetch(`${appWithRoutesUrl}/api/push/config`),
    ]);
    expect(authRes.status).toBe(401);
    expect(authRes.headers.get('cache-control')).toBe('no-store');
    expect(predRes.status).toBe(401);
    expect(predRes.headers.get('cache-control')).toBe('no-store');
    expect(pushRes.status).toBe(200);
    expect(pushRes.headers.get('cache-control')).toBe('no-store');
  });

  it('returns HTTP 404 JSON for unknown routes', async () => {
    const res = await fetch(`${baseUrl}/api/does-not-exist`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.code).toBe('NOT_FOUND');
  });

  it('returns HTTP 400 JSON for malformed JSON bodies', async () => {
    const res = await fetch(`${baseUrl}/api/health`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid-json',
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.code).toBe('INVALID_JSON');
  });

  it('returns HTTP 413 JSON for oversized JSON bodies (>64kb)', async () => {
    const oversized = JSON.stringify({ data: 'a'.repeat(70_000) });
    const res = await fetch(`${baseUrl}/api/health`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: oversized,
    });
    expect(res.status).toBe(413);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.code).toBe('PAYLOAD_TOO_LARGE');
  });
});
