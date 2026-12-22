import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { PrismaClient } from '../generated/prisma/client.js';

/**
 * Holds a reusable PostgreSQL pool and Prisma Client for the current process.
 * Prisma 7 requires an explicit driver adapter (@prisma/adapter-pg) for PostgreSQL.
 */
export interface DatabaseHandle {
  pool: pg.Pool;
  prisma: PrismaClient;
  checkConnectivity: () => Promise<void>;
  disconnect: () => Promise<void>;
}

export function createDatabase(databaseUrl: string): DatabaseHandle {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  // Prevent unhandled EventEmitter errors from crashing the process when an idle connection drops.
  pool.on('error', (err) => {
    console.error('[db] Unexpected idle PostgreSQL client error:', err.message);
  });
  const adapter = new PrismaPg(pool);
  const prisma = new PrismaClient({ adapter });

  return {
    pool,
    prisma,
    async checkConnectivity() {
      // Non-destructive ping verifying PostgreSQL accepts queries via Prisma.
      await prisma.$queryRaw`SELECT 1 AS ok`;
    },
    async disconnect() {
      await prisma.$disconnect();
      await pool.end();
    },
  };
}
