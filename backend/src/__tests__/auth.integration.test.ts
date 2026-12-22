import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { createDatabase, type DatabaseHandle } from '../db/prisma.js';
import { createAuthRateLimiter, type AuthRateLimiter } from '../middleware/auth-rate-limit.js';
import { createAuthenticate } from '../middleware/authenticate.js';
import { authorize } from '../middleware/authorize.js';
import { hashPassword } from '../modules/auth/password.js';
import { getTestDatabaseUrl } from './test-db.js';

const TEST_ENV = {
  jwtSecret: 'integration-test-jwt-secret-with-more-than-thirty-two-bytes',
  jwtExpiresIn: '24h',
  jwtIssuer: 'krikbuzz-live',
  jwtAudience: 'krikbuzz-live-api',
  bcryptRounds: 4, // Fast cost strictly for test suite speed (prod/dev default is 12).
  trustProxy: false,
  authRateLimitWindowMs: 60_000,
  authRateLimitMaxIp: 100,
  authRateLimitMaxLoginAccount: 50,
  authMaxConcurrentBcrypt: 20,
};

describe('auth & RBAC integration (krikbuzz_test)', () => {
  const runId = randomUUID().slice(0, 8);
  const createdEmails: string[] = [];

  let db: DatabaseHandle;
  let rateLimiter: AuthRateLimiter;
  let server: Server;
  let baseUrl: string;
  let rbacServer: Server;
  let rbacBaseUrl: string;

  const trackEmail = (local: string) => {
    const email = `${local}-${runId}@example.com`;
    createdEmails.push(email);
    return email;
  };

  beforeAll(async () => {
    db = createDatabase(getTestDatabaseUrl());
    rateLimiter = createAuthRateLimiter({
      windowMs: TEST_ENV.authRateLimitWindowMs,
      maxIpRequests: TEST_ENV.authRateLimitMaxIp,
      maxLoginAccountRequests: TEST_ENV.authRateLimitMaxLoginAccount,
      maxConcurrentAuthOps: TEST_ENV.authMaxConcurrentBcrypt,
    });

    server = createServer(createApp({ prisma: db.prisma, env: TEST_ENV, rateLimiter }));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    // Isolated test-only app for verifying authorize('ADMIN') without adding fake prod routes.
    const rbacApp = express();
    const authenticate = createAuthenticate(db.prisma, {
      secret: TEST_ENV.jwtSecret,
      expiresIn: TEST_ENV.jwtExpiresIn,
      issuer: TEST_ENV.jwtIssuer,
      audience: TEST_ENV.jwtAudience,
    });
    rbacApp.get('/test/fan', authenticate, (_req, res) => {
      res.status(200).json({ ok: true });
    });
    rbacApp.post('/test/admin', authenticate, authorize('ADMIN'), (_req, res) => {
      res.status(200).json({ ok: true });
    });
    rbacServer = createServer(rbacApp);
    await new Promise<void>((resolve) => rbacServer.listen(0, '127.0.0.1', resolve));
    rbacBaseUrl = `http://127.0.0.1:${(rbacServer.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    rateLimiter.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => rbacServer.close(() => resolve()));
    await db.prisma.user.deleteMany({ where: { email: { in: createdEmails } } });
    await db.disconnect();
  });

  it('signs up a FAN persistently, excludes passwordHash, and rejects role escalation', async () => {
    const email = trackEmail('fan1');
    const escalationRes = await fetch(`${baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email,
        password: 'ValidPassword123',
        name: 'Sneaky User',
        role: 'ADMIN',
      }),
    });
    expect(escalationRes.status).toBe(400);

    const res = await fetch(`${baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: `  ${email.toUpperCase()}  `,
        password: 'ValidPassword123',
        name: 'Cricket Fan',
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { token: string; user: Record<string, unknown> };
    expect(typeof body.token).toBe('string');
    expect(body.user.email).toBe(email);
    expect(body.user.role).toBe('FAN');
    expect(body.user.passwordHash).toBeUndefined();

    const persisted = await db.prisma.user.findUnique({ where: { email } });
    expect(persisted).not.toBeNull();
    expect(persisted!.passwordHash).not.toBe('ValidPassword123');
  });

  it('rejects duplicate and case-insensitive duplicate emails with 409', async () => {
    const email = trackEmail('dup');
    const first = await fetch(`${baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'ValidPassword123', name: 'Dup One' }),
    });
    expect(first.status).toBe(201);

    const second = await fetch(`${baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: email.toUpperCase(),
        password: 'ValidPassword123',
        name: 'Dup Two',
      }),
    });
    expect(second.status).toBe(409);
  });

  it('handles concurrent duplicate signups safely (exactly one 201, rest 409)', async () => {
    const email = trackEmail('race');
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        fetch(`${baseUrl}/api/auth/signup`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email,
            password: 'ValidPassword123',
            name: `Racer ${idx}`,
          }),
        }),
      ),
    );
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toStrictEqual([201, 409, 409, 409, 409]);
  });

  it('validates login and returns generic 401 for wrong password and unknown account', async () => {
    const email = trackEmail('login');
    await fetch(`${baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'CorrectPassword123', name: 'Login User' }),
    });

    const ok = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: email.toUpperCase(), password: 'CorrectPassword123' }),
    });
    expect(ok.status).toBe(200);
    const okBody = (await ok.json()) as { token: string; user: Record<string, unknown> };
    expect(okBody.user.passwordHash).toBeUndefined();

    const wrongPw = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'WrongPassword123' }),
    });
    const missingUser = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: `missing-${runId}@example.com`, password: 'WrongPassword123' }),
    });

    expect(wrongPw.status).toBe(401);
    expect(missingUser.status).toBe(401);
    expect(await wrongPw.json()).toStrictEqual(await missingUser.json());
  });

  it('enforces 401/403 RBAC, respects revoked ADMIN role, and blocks deleted users', async () => {
    // Missing and malformed tokens
    expect((await fetch(`${rbacBaseUrl}/test/fan`)).status).toBe(401);
    expect(
      (await fetch(`${rbacBaseUrl}/test/fan`, { headers: { Authorization: 'Basic abc' } })).status,
    ).toBe(401);

    // FAN token
    const fanEmail = trackEmail('rbac-fan');
    const fanSignup = await fetch(`${baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: fanEmail, password: 'ValidPassword123', name: 'Fan' }),
    });
    const { token: fanToken, user: fanUser } = (await fanSignup.json()) as {
      token: string;
      user: { id: string };
    };

    expect(
      (await fetch(`${rbacBaseUrl}/test/fan`, { headers: { Authorization: `Bearer ${fanToken}` } }))
        .status,
    ).toBe(200);
    expect(
      (
        await fetch(`${rbacBaseUrl}/test/admin`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${fanToken}` },
        })
      ).status,
    ).toBe(403);

    // ADMIN created directly in test DB (never via public signup)
    const adminEmail = trackEmail('rbac-admin');
    const adminPw = 'AdminSecretPass123';
    const adminHash = await hashPassword(adminPw, TEST_ENV.bcryptRounds);
    const admin = await db.prisma.user.create({
      data: { email: adminEmail, passwordHash: adminHash, name: 'Admin', role: 'ADMIN' },
    });

    const adminLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: adminEmail, password: adminPw }),
    });
    const { token: adminToken } = (await adminLogin.json()) as { token: string };

    expect(
      (
        await fetch(`${rbacBaseUrl}/test/admin`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}` },
        })
      ).status,
    ).toBe(200);

    // Revoke ADMIN in DB — same existing JWT must immediately get 403!
    await db.prisma.user.update({ where: { id: admin.id }, data: { role: 'FAN' } });
    expect(
      (
        await fetch(`${rbacBaseUrl}/test/admin`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}` },
        })
      ).status,
    ).toBe(403);

    // Delete FAN — same existing JWT must immediately get 401!
    await db.prisma.user.delete({ where: { id: fanUser.id } });
    expect(
      (await fetch(`${rbacBaseUrl}/test/fan`, { headers: { Authorization: `Bearer ${fanToken}` } }))
        .status,
    ).toBe(401);
  });

  it('rejects expired and invalid-signature JWTs over HTTP with 401', async () => {
    const { signAuthToken } = await import('../modules/auth/jwt.js');
    const expiredToken = signAuthToken(randomUUID(), {
      secret: TEST_ENV.jwtSecret,
      expiresIn: '-10s',
      issuer: TEST_ENV.jwtIssuer,
      audience: TEST_ENV.jwtAudience,
    });
    const wrongSigToken = signAuthToken(randomUUID(), {
      secret: 'another-valid-secret-that-is-over-thirty-two-bytes-long',
      expiresIn: '1h',
      issuer: TEST_ENV.jwtIssuer,
      audience: TEST_ENV.jwtAudience,
    });

    expect(
      (
        await fetch(`${rbacBaseUrl}/test/fan`, {
          headers: { Authorization: `Bearer ${expiredToken}` },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(`${rbacBaseUrl}/test/fan`, {
          headers: { Authorization: `Bearer ${wrongSigToken}` },
        })
      ).status,
    ).toBe(401);
  });

  it('returns safe 500 (not 401) when database fails inside authenticate middleware', async () => {
    const { signAuthToken } = await import('../modules/auth/jwt.js');
    const token = signAuthToken(randomUUID(), {
      secret: TEST_ENV.jwtSecret,
      expiresIn: '1h',
      issuer: TEST_ENV.jwtIssuer,
      audience: TEST_ENV.jwtAudience,
    });

    const failingPrisma = {
      user: {
        findUnique: async () => {
          throw new Error('simulated postgres outage');
        },
      },
    } as unknown as Parameters<typeof createAuthenticate>[0];

    const failApp = createApp({ prisma: failingPrisma, env: TEST_ENV });
    const failServer = createServer(failApp);
    await new Promise<void>((resolve) => failServer.listen(0, '127.0.0.1', resolve));
    const failUrl = `http://127.0.0.1:${(failServer.address() as AddressInfo).port}`;

    try {
      const res = await fetch(`${failUrl}/api/auth/me`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(500);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).toStrictEqual({ error: 'Internal server error', code: 'INTERNAL_ERROR' });
    } finally {
      await new Promise<void>((resolve) => failServer.close(() => resolve()));
    }
  });
});
