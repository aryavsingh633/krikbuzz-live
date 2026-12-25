import { createDatabase } from '../db/prisma.js';
import {
  recoverHistoricalAiJobs,
  type RecoveryScope,
} from '../modules/commentary/ai-job.recovery.js';

/**
 * Explicit, safe historical AI job recovery CLI (defaults to --dry-run).
 * Usage:
 *   npm --workspace=backend exec tsx --env-file-if-exists=.env src/scripts/recover-ai-jobs.ts --scope=all
 *   npm --workspace=backend exec tsx --env-file-if-exists=.env src/scripts/recover-ai-jobs.ts --scope=quota --limit=25 --apply
 */
async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const scopeArg = args.find((a) => a.startsWith('--scope='))?.split('=')[1] ?? 'quota';
  const limitRaw = args.find((a) => a.startsWith('--limit='))?.split('=')[1];
  const matchId = args.find((a) => a.startsWith('--matchId='))?.split('=')[1];

  const validScopes = new Set<RecoveryScope>(['quota', 'validation', 'expired', 'all']);
  if (!validScopes.has(scopeArg as RecoveryScope)) {
    throw new Error(`Invalid --scope="${scopeArg}". Expected one of: quota, validation, expired, all`);
  }
  const limit = limitRaw ? Number(limitRaw) : 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new Error(`Invalid --limit="${limitRaw}". Expected integer between 1 and 200`);
  }

  const dbUrl = (process.env.DATABASE_URL ?? '').trim();
  if (!dbUrl) {
    throw new Error('DATABASE_URL is required');
  }

  const db = createDatabase(dbUrl);
  try {
    const result = await recoverHistoricalAiJobs(db.prisma, {
      scope: scopeArg as RecoveryScope,
      limit,
      dryRun: !apply,
      matchId,
    });
    console.log(JSON.stringify(result, null, 2));
    if (!apply) {
      console.log('Dry-run only. Pass --apply to execute bounded recovery.');
    }
  } finally {
    await db.disconnect();
  }
}

main().catch((err) => {
  console.error('[recover-ai-jobs] Error:', err instanceof Error ? err.message : err);
  process.exit(1);
});
