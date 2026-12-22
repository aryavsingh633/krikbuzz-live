import { describe, expect, it } from 'vitest';
import { hashPassword, verifyPassword } from '../modules/auth/password.js';

describe('password utilities (bcrypt)', () => {
  it('hashes password without storing plaintext and verifies correctly', async () => {
    const plain = 'CricketFans!2026';
    const hash = await hashPassword(plain, 4);

    expect(hash).not.toBe(plain);
    expect(hash.startsWith('$2')).toBe(true);
    expect(await verifyPassword(plain, hash)).toBe(true);
    expect(await verifyPassword('WrongPassword!', hash)).toBe(false);
  });

  it('preserves leading and trailing spaces without trimming', async () => {
    const hash = await hashPassword(' spaced pass ', 4);
    expect(await verifyPassword(' spaced pass ', hash)).toBe(true);
    expect(await verifyPassword('spaced pass', hash)).toBe(false);
  });

  it('rejects ASCII passwords exceeding bcrypt 72-byte limit', async () => {
    const overLimit = 'a'.repeat(73);
    await expect(hashPassword(overLimit, 4)).rejects.toThrow(/72 UTF-8 bytes/);
    const exactLimit = 'a'.repeat(72);
    const hash = await hashPassword(exactLimit, 4);
    expect(await verifyPassword(exactLimit, hash)).toBe(true);
    expect(await verifyPassword(overLimit, hash)).toBe(false);
  });

  it('enforces 72-byte limit on multi-byte Unicode passwords', async () => {
    // Each cricket bat/ball emoji takes 4 UTF-8 bytes (19 emojis = 76 bytes, only 19 JS chars).
    const unicodeOverLimit = '🏏'.repeat(19);
    expect(unicodeOverLimit.length).toBeLessThan(72);
    expect(Buffer.byteLength(unicodeOverLimit, 'utf8')).toBe(76);
    await expect(hashPassword(unicodeOverLimit, 4)).rejects.toThrow(/72 UTF-8 bytes/);

    const unicodeExactLimit = '🏏'.repeat(18);
    expect(Buffer.byteLength(unicodeExactLimit, 'utf8')).toBe(72);
    const hash = await hashPassword(unicodeExactLimit, 4);
    expect(await verifyPassword(unicodeExactLimit, hash)).toBe(true);
  });

  it('returns false safely for invalid or empty stored hashes', async () => {
    expect(await verifyPassword('password123', '')).toBe(false);
    expect(await verifyPassword('password123', 'not-a-bcrypt-hash')).toBe(false);
  });
});
