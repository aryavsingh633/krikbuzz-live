import jwt from 'jsonwebtoken';
import { describe, expect, it } from 'vitest';
import { signAuthToken, verifyAuthToken, type JwtConfig } from '../modules/auth/jwt.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';

const JWT_CONFIG: JwtConfig = {
  secret: 'unit-test-jwt-secret-with-more-than-thirty-two-bytes-ok',
  expiresIn: '24h',
  issuer: 'krikbuzz-live',
  audience: 'krikbuzz-live-api',
};

describe('JWT utilities', () => {
  it('signs and verifies a valid HS256 token containing minimal claims', () => {
    const token = signAuthToken(USER_ID, JWT_CONFIG);
    const verified = verifyAuthToken(token, JWT_CONFIG);

    expect(verified.sub).toBe(USER_ID);
    expect(verified.exp).toBeGreaterThan(verified.iat);

    const decodedRaw = jwt.decode(token) as Record<string, unknown>;
    expect(decodedRaw.role).toBeUndefined();
    expect(decodedRaw.passwordHash).toBeUndefined();
    expect(decodedRaw.email).toBeUndefined();
  });

  it('rejects tokens signed with the wrong secret', () => {
    const token = signAuthToken(USER_ID, {
      ...JWT_CONFIG,
      secret: 'different-secret-that-is-also-at-least-thirty-two-bytes',
    });
    expect(() => verifyAuthToken(token, JWT_CONFIG)).toThrow(/Invalid or expired/);
  });

  it('rejects expired tokens', () => {
    const expired = jwt.sign({}, JWT_CONFIG.secret, {
      algorithm: 'HS256',
      subject: USER_ID,
      issuer: JWT_CONFIG.issuer,
      audience: JWT_CONFIG.audience,
      expiresIn: -10,
    });
    expect(() => verifyAuthToken(expired, JWT_CONFIG)).toThrow(/Invalid or expired/);
  });

  it('rejects malformed tokens', () => {
    expect(() => verifyAuthToken('not.a.jwt', JWT_CONFIG)).toThrow(/Invalid or expired/);
    expect(() => verifyAuthToken('', JWT_CONFIG)).toThrow(/required/);
  });

  it('rejects tokens with unexpected algorithm (HS512 / alg:none)', () => {
    const hs512 = jwt.sign({}, JWT_CONFIG.secret, {
      algorithm: 'HS512',
      subject: USER_ID,
      issuer: JWT_CONFIG.issuer,
      audience: JWT_CONFIG.audience,
      expiresIn: '1h',
    });
    expect(() => verifyAuthToken(hs512, JWT_CONFIG)).toThrow(/Invalid or expired/);

    const unsignedHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const unsignedBody = Buffer.from(
      JSON.stringify({ sub: USER_ID, iss: JWT_CONFIG.issuer, aud: JWT_CONFIG.audience }),
    ).toString('base64url');
    expect(() => verifyAuthToken(`${unsignedHeader}.${unsignedBody}.`, JWT_CONFIG)).toThrow(
      /Invalid or expired/,
    );
  });

  it('rejects wrong issuer or audience', () => {
    const wrongIss = signAuthToken(USER_ID, { ...JWT_CONFIG, issuer: 'other-issuer' });
    expect(() => verifyAuthToken(wrongIss, JWT_CONFIG)).toThrow(/Invalid or expired/);

    const wrongAud = signAuthToken(USER_ID, { ...JWT_CONFIG, audience: 'other-audience' });
    expect(() => verifyAuthToken(wrongAud, JWT_CONFIG)).toThrow(/Invalid or expired/);
  });

  it('rejects tokens with non-UUID subject claims', () => {
    const badSub = jwt.sign({}, JWT_CONFIG.secret, {
      algorithm: 'HS256',
      subject: 'not-a-uuid',
      issuer: JWT_CONFIG.issuer,
      audience: JWT_CONFIG.audience,
      expiresIn: '1h',
    });
    expect(() => verifyAuthToken(badSub, JWT_CONFIG)).toThrow(/subject claim/);
  });
});
