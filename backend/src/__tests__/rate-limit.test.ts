import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { createAuthRateLimiter, type AuthRateLimiter } from '../middleware/auth-rate-limit.js';

describe('auth rate limiter', () => {
  let limiter: AuthRateLimiter | null = null;
  let server: Server | null = null;

  afterEach(async () => {
    limiter?.close();
    limiter = null;
    if (server) {
      await new Promise<void>((resolve, reject) => {
        server!.close((err) => (err ? reject(err) : resolve()));
      });
      server = null;
    }
  });

  async function startTestApp(opts: Parameters<typeof createAuthRateLimiter>[0]) {
    limiter = createAuthRateLimiter(opts);
    const app = express();
    app.set('trust proxy', false);
    app.use(express.json());
    app.post('/login', limiter.login, (_req, res) => {
      res.status(200).json({ ok: true });
    });
    server = createServer(app);
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    return `http://127.0.0.1:${port}`;
  }

  it('allows requests up to limit, returns 429 with Retry-After, and recovers after window', async () => {
    let clock = 1_000;
    const baseUrl = await startTestApp({
      windowMs: 10_000,
      maxIpRequests: 2,
      maxLoginAccountRequests: 5,
      maxConcurrentAuthOps: 4,
      now: () => clock,
    });

    const r1 = await fetch(`${baseUrl}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'a@example.com' }),
    });
    const r2 = await fetch(`${baseUrl}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'a@example.com' }),
    });
    const r3 = await fetch(`${baseUrl}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'a@example.com' }),
    });

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(429);
    expect(Number(r3.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);

    clock += 10_001;
    limiter!.sweep();
    expect(limiter!.stats().ipKeys).toBe(0);
    expect(limiter!.stats().accountKeys).toBe(0);

    const r4 = await fetch(`${baseUrl}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'a@example.com' }),
    });
    expect(r4.status).toBe(200);
  });

  it('ignores forged X-Forwarded-For headers when trust proxy is disabled', async () => {
    const baseUrl = await startTestApp({
      windowMs: 60_000,
      maxIpRequests: 2,
      maxLoginAccountRequests: 10,
      maxConcurrentAuthOps: 4,
    });

    for (let i = 1; i <= 2; i++) {
      const res = await fetch(`${baseUrl}/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': `203.0.113.${i}`,
        },
        body: JSON.stringify({ email: `u${i}@example.com` }),
      });
      expect(res.status).toBe(200);
    }

    const blocked = await fetch(`${baseUrl}/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': '198.51.100.99',
      },
      body: JSON.stringify({ email: 'u3@example.com' }),
    });
    expect(blocked.status).toBe(429);
  });

  it('bounds memory via maxKeys eviction under unique account floods', async () => {
    const baseUrl = await startTestApp({
      windowMs: 60_000,
      maxIpRequests: 100,
      maxLoginAccountRequests: 10,
      maxConcurrentAuthOps: 4,
      maxKeys: 3,
    });

    for (let i = 1; i <= 6; i++) {
      await fetch(`${baseUrl}/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: `flood-${i}@example.com` }),
      });
    }

    expect(limiter!.stats().accountKeys).toBeLessThanOrEqual(3);
  });

  it('enforces bcrypt concurrency cap and always releases slots on errors', async () => {
    limiter = createAuthRateLimiter({
      windowMs: 60_000,
      maxIpRequests: 50,
      maxLoginAccountRequests: 50,
      maxConcurrentAuthOps: 1,
    });

    let releaseFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      const app = express();
      app.use(express.json());
      app.post('/slow', limiter!.login, async (_req, res) => {
        resolve();
        await new Promise<void>((done) => {
          releaseFirst = done;
        });
        res.status(500).json({ error: 'simulated failure' });
      });
      server = createServer(app);
    });

    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server!.address() as AddressInfo).port}/slow`;

    const firstReq = fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'slow@example.com' }),
    });
    await firstStarted;

    const busyRes = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'second@example.com' }),
    });
    expect(busyRes.status).toBe(429);
    expect(limiter.stats().activeOps).toBe(1);

    releaseFirst();
    const firstRes = await firstReq;
    expect(firstRes.status).toBe(500);
    // Allow close/finish listener microtask to settle
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(limiter.stats().activeOps).toBe(0);
  });
});
