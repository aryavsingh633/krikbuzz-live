import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createDatabase } from '../db/prisma.js';
import { hashPassword } from '../modules/auth/password.js';
import { validateEmail, validateName, validatePassword } from '../utils/validators.js';

/**
 * Controlled, explicitly invoked CLI script to provision an initial ADMIN account.
 * Safety rules:
 * - Never runs automatically during server startup.
 * - Never hardcodes credentials.
 * - Never auto-promotes an existing FAN account.
 * - Never silently overwrites an existing ADMIN password.
 * - Never logs passwords or password hashes.
 */
async function main() {
  const envPath = resolve(import.meta.dirname, '../../.env');
  if (existsSync(envPath) && typeof process.loadEnvFile === 'function') {
    process.loadEnvFile(envPath);
  }

  const databaseUrl = (process.env.DATABASE_URL ?? '').trim();
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required');
  }

  const rawEmail = process.env.ADMIN_EMAIL;
  const rawPassword = process.env.ADMIN_PASSWORD;
  const rawName = process.env.ADMIN_NAME;
  const rounds = Number(process.env.BCRYPT_ROUNDS ?? '12');

  if (!rawEmail || !rawPassword || !rawName) {
    throw new Error(
      'ADMIN_EMAIL, ADMIN_PASSWORD, and ADMIN_NAME environment variables are required.',
    );
  }
  const minRounds = process.env.NODE_ENV === 'production' ? 10 : 4;
  if (!Number.isInteger(rounds) || rounds < minRounds || rounds > 15) {
    throw new Error(`BCRYPT_ROUNDS must be an integer between ${minRounds} and 15.`);
  }

  const email = validateEmail(rawEmail);
  const password = validatePassword(rawPassword, { enforceMinLength: true });
  const name = validateName(rawName);

  const db = createDatabase(databaseUrl);
  try {
    const existing = await db.prisma.user.findUnique({
      where: { email },
      select: { id: true, email: true, role: true },
    });

    if (existing) {
      if (existing.role === 'ADMIN') {
        console.log(`[admin:init] ADMIN account already exists for ${email}. No changes made.`);
        return;
      }
      throw new Error(
        `Account ${email} already exists with role ${existing.role}. Refusing to auto-promote a FAN account.`,
      );
    }

    const passwordHash = await hashPassword(password, rounds);
    try {
      const created = await db.prisma.user.create({
        data: {
          email,
          passwordHash,
          name,
          role: 'ADMIN',
        },
        select: { id: true, email: true, role: true },
      });
      console.log(`[admin:init] Created ADMIN account ${created.email} (id: ${created.id}).`);
    } catch (err) {
      // Handle concurrent admin:init invocations safely via UNIQUE(email) rather than crashing blindly.
      if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'P2002') {
        const raced = await db.prisma.user.findUnique({
          where: { email },
          select: { id: true, email: true, role: true },
        });
        if (raced?.role === 'ADMIN') {
          console.log(
            `[admin:init] ADMIN account already created concurrently for ${email}. No changes made.`,
          );
          return;
        }
        throw new Error(
          `Account ${email} was created concurrently with role ${raced?.role ?? 'UNKNOWN'}. Refusing to auto-promote.`,
          { cause: err },
        );
      }
      throw err;
    }
  } finally {
    await db.disconnect();
  }
}

main().catch((err) => {
  console.error('[admin:init] Failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
