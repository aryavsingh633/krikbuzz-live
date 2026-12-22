import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseEnv } from '../config/env.js';
import { createDatabase, type DatabaseHandle } from '../db/prisma.js';

describe('PostgreSQL connectivity smoke test', () => {
  let db: DatabaseHandle;

  beforeAll(() => {
    const envPath = resolve(import.meta.dirname, '../../.env');
    if (!process.env.DATABASE_URL && existsSync(envPath) && typeof process.loadEnvFile === 'function') {
      process.loadEnvFile(envPath);
    }
    const env = parseEnv(process.env);
    db = createDatabase(env.databaseUrl);
  });

  afterAll(async () => {
    if (db) {
      await db.disconnect();
    }
  });

  it('executes a non-destructive SELECT 1 through Prisma Client', async () => {
    const rows = await db.prisma.$queryRaw<Array<{ ok: number }>>`SELECT 1 AS ok`;
    expect(rows).toStrictEqual([{ ok: 1 }]);
  });
});
