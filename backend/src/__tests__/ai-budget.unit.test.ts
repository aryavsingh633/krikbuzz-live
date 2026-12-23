import { describe, expect, it } from 'vitest';
import { AiBudgetManager } from '../modules/ai/index.js';

describe('shared AiBudgetManager quota & interactive reservation', () => {
  it('reserves interactive RPM and RPD so background commentary never starves chat or Ask', () => {
    let now = 100_000;
    const budget = new AiBudgetManager(
      {
        provider: 'groq',
        maxRequestsPerMinute: 5,
        maxRequestsPerDay: 10,
        maxTokensPerMinute: 5_000,
        maxConcurrent: 2,
        interactiveReservedRpm: 2,
        interactiveReservedRpd: 3,
      },
      () => now,
    );

    // Commentary can only use 5 - 2 = 3 RPM.
    const r1 = budget.tryAcquire('commentary', 300);
    const r2 = budget.tryAcquire('commentary', 300);
    expect(r1.allowed && r2.allowed).toBe(true);
    if (r1.allowed) r1.reservation.release(250);
    if (r2.allowed) r2.reservation.release(250);

    const r3 = budget.tryAcquire('commentary', 300);
    expect(r3.allowed).toBe(true);
    if (r3.allowed) r3.reservation.release(250);

    // 4th commentary call blocked to protect interactive reserve!
    const r4 = budget.tryAcquire('commentary', 300);
    expect(r4.allowed).toBe(false);
    if (!r4.allowed) expect(r4.reason).toBe('GLOBAL_RPM_LIMIT');

    // Interactive moderation & Ask CAN still use the reserved capacity!
    const m = budget.tryAcquire('moderation', 300);
    const a = budget.tryAcquire('ask', 300);
    expect(m.allowed).toBe(true);
    expect(a.allowed).toBe(true);
    if (m.allowed) m.reservation.release(200);
    if (a.allowed) a.reservation.release(200);

    // 6th call hits global RPM ceiling.
    const m2 = budget.tryAcquire('moderation', 300);
    expect(m2.allowed).toBe(false);

    // Advance past 60s window -> commentary allowed again.
    now += 61_000;
    const r5 = budget.tryAcquire('commentary', 300);
    expect(r5.allowed).toBe(true);
    if (r5.allowed) r5.reservation.release(250);
  });

  it('enforces shared concurrency cap, TPM ceiling, HTTP 429 cooldown, and restart daily seeding', () => {
    let now = 1_000_000;
    const budget = new AiBudgetManager(
      {
        provider: 'groq',
        maxRequestsPerMinute: 20,
        maxRequestsPerDay: 5,
        maxTokensPerMinute: 1_000,
        maxConcurrent: 1,
        interactiveReservedRpm: 0,
        interactiveReservedRpd: 0,
      },
      () => now,
    );

    const first = budget.tryAcquire('moderation', 400);
    expect(first.allowed).toBe(true);
    // Second concurrent call blocked while first holds slot.
    const second = budget.tryAcquire('ask', 400);
    expect(second.allowed).toBe(false);
    if (!second.allowed) expect(second.reason).toBe('CONCURRENCY_LIMIT');
    if (first.allowed) first.reservation.release(600);

    // TPM limit blocks call exceeding 1,000 tokens in last minute (600 + 500 > 1,000).
    const tpmBlocked = budget.tryAcquire('ask', 500);
    expect(tpmBlocked.allowed).toBe(false);
    if (!tpmBlocked.allowed) expect(tpmBlocked.reason).toBe('GLOBAL_TPM_LIMIT');

    // HTTP 429 triggers global cooldown preventing retry storms.
    budget.recordProviderRateLimit(10_000);
    const cool = budget.tryAcquire('commentary', 100);
    expect(cool.allowed).toBe(false);
    if (!cool.allowed) expect(cool.reason).toBe('COOLDOWN_429');

    now += 11_000;
    // Daily seed counts toward RPD across restart!
    budget.seedRecentDailyUsage([
      new Date(now - 60_000),
      new Date(now - 120_000),
      new Date(now - 180_000),
      new Date(now - 240_000),
    ]);
    const dayBlocked = budget.tryAcquire('commentary', 100);
    expect(dayBlocked.allowed).toBe(false);
    if (!dayBlocked.allowed) expect(dayBlocked.reason).toBe('GLOBAL_RPD_LIMIT');
  });

  it('enforces daily token budget (TPD) with interactive token reservation', () => {
    const budget = new AiBudgetManager({
      provider: 'groq',
      maxRequestsPerMinute: 100,
      maxRequestsPerDay: 1_000,
      maxTokensPerMinute: 50_000,
      maxTokensPerDay: 1_000,
      maxConcurrent: 4,
      interactiveReservedRpm: 0,
      interactiveReservedRpd: 0,
      interactiveReservedTpd: 400,
    });

    // Commentary can spend up to 1000 - 400 = 600 TPD.
    const c1 = budget.tryAcquire('commentary', 500);
    expect(c1.allowed).toBe(true);
    if (c1.allowed) c1.reservation.release(500);

    const c2 = budget.tryAcquire('commentary', 200);
    expect(c2.allowed).toBe(false);
    if (!c2.allowed) expect(c2.reason).toBe('GLOBAL_TPD_LIMIT');

    // Interactive Ask can still consume the reserved 400 tokens!
    const a1 = budget.tryAcquire('ask', 300);
    expect(a1.allowed).toBe(true);
    if (a1.allowed) a1.reservation.release(300);
    expect(budget.snapshot().tokensLastDay).toBe(800);
  });
});
