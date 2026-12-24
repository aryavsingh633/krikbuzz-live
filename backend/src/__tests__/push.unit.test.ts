import { describe, expect, it } from 'vitest';
import { parseEnv } from '../config/env.js';
import {
  buildWicketNotificationPayload,
  isSafeMatchNavigationPath,
  validatePushEndpoint,
  validatePushSubscriptionBody,
} from '../modules/push/index.js';

const VALID_P256DH = 'B' + 'A'.repeat(86);
const VALID_AUTH = 'A'.repeat(22);

describe('Phase 13.1 (B1) — Push SSRF, Validation, Payload & Env Tests', () => {
  it('accepts approved browser push-service HTTPS endpoints and rejects SSRF targets', () => {
    expect(validatePushEndpoint('https://fcm.googleapis.com/fcm/send/abc123')).toContain('fcm.googleapis.com');
    expect(validatePushEndpoint('https://updates.push.services.mozilla.com/wpush/v2/xyz')).toContain('mozilla.com');
    expect(validatePushEndpoint('https://web.push.apple.com/QABCD123')).toContain('apple.com');
    expect(validatePushEndpoint('https://wns2-par02p.notify.windows.com/w/?token=123')).toContain('notify.windows.com');

    const blocked = [
      'http://fcm.googleapis.com/fcm/send/abc',
      'https://localhost/push',
      'https://127.0.0.1/push',
      'https://10.0.0.1/push',
      'https://169.254.169.254/latest/meta-data/',
      'https://[::1]/push',
      'https://metadata.google.internal/computeMetadata/v1/',
      'https://user:pass@fcm.googleapis.com/fcm/send/abc',
      'https://fcm.googleapis.com:8443/fcm/send/abc',
      'https://evil.example.com/push',
      'https://fcm.googleapis.com.evil.com/push',
    ];
    for (const url of blocked) {
      expect(() => validatePushEndpoint(url)).toThrow();
    }
  });

  it('validates subscription body keys, strips unexpected fields, and checks navigation paths', () => {
    const ok = validatePushSubscriptionBody({
      endpoint: 'https://fcm.googleapis.com/fcm/send/token-1',
      keys: { p256dh: VALID_P256DH, auth: VALID_AUTH },
      userAgent: 'Chrome/130\u0007',
      matchIds: ['demo', 'demo'],
    });
    expect(ok.matchIds).toStrictEqual(['demo']);
    expect(ok.userAgent).toBe('Chrome/130');

    expect(() =>
      validatePushSubscriptionBody({
        endpoint: 'https://fcm.googleapis.com/fcm/send/token-1',
        keys: { p256dh: 'short', auth: VALID_AUTH },
      }),
    ).toThrow();
    expect(() =>
      validatePushSubscriptionBody({
        endpoint: 'https://fcm.googleapis.com/fcm/send/token-1',
        keys: { p256dh: VALID_P256DH, auth: VALID_AUTH },
        userId: 'spoofed',
      }),
    ).toThrow();

    expect(isSafeMatchNavigationPath('/matches/demo')).toBe(true);
    expect(isSafeMatchNavigationPath('/matches/match-2')).toBe(true);
    expect(isSafeMatchNavigationPath('https://evil.com/matches/demo')).toBe(false);
    expect(isSafeMatchNavigationPath('//evil.com/matches/demo')).toBe(false);
    expect(isSafeMatchNavigationPath('javascript:alert(1)')).toBe(false);
    expect(isSafeMatchNavigationPath('/matches/../admin')).toBe(false);
    expect(isSafeMatchNavigationPath('/matches/demo?next=https://evil.com')).toBe(false);
  });

  it('builds deterministic wicket alert payloads with stable tags and no PII', () => {
    const p = buildWicketNotificationPayload({
      matchId: 'demo',
      cycleNumber: 2,
      seq: 145,
      battingTeamCode: 'IND',
      dismissedBatterName: 'Virat Kohli',
      wicketType: 'CAUGHT',
      scoreRunsAfter: 112,
      wicketsAfter: 3,
      legalBallsAfter: 74,
      timestampIso: '2026-12-24T12:00:00.000Z',
    });
    expect(p.title).toBe('WICKET! IND 112/3');
    expect(p.body).toContain('Virat Kohli (caught)');
    expect(p.body).toContain('12.2 ov');
    expect(p.url).toBe('/matches/demo');
    expect(p.tag).toBe('wicket:demo:c2:s145');
  });

  it('rejects PUSH_ENABLED=true without valid VAPID keys and subject', () => {
    expect(() =>
      parseEnv({
        DATABASE_URL: 'postgresql://u:p@127.0.0.1:5434/krikbuzz_test',
        JWT_SECRET: 'x'.repeat(40),
        PUSH_ENABLED: 'true',
      }),
    ).toThrow(/VAPID_PUBLIC_KEY/);
  });
});
