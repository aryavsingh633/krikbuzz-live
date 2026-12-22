import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseHandle } from '../db/prisma.js';
import { getTestDatabaseUrl } from './test-db.js';

describe('PostgreSQL connectivity smoke test (krikbuzz_test)', () => {
  let db: DatabaseHandle;

  beforeAll(() => {
    db = createDatabase(getTestDatabaseUrl());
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
