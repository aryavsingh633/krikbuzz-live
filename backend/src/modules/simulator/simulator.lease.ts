import type { Prisma, PrismaClient } from '../../generated/prisma/client.js';
import type { SimulatorLeaseState } from './simulator.types.js';

interface LeaseRow {
  match_id: string;
  owner_id: string;
  fencing_epoch: bigint;
  lease_until: Date;
}

/**
 * Atomically acquires an expired/unclaimed lease (incrementing fencing_epoch) OR renews an
 * existing lease owned by `ownerId` (keeping fencing_epoch stable).
 * Uses PostgreSQL clock_timestamp() (wall-clock time when the row lock is held, NOT transaction-
 * start NOW()) so synchronized application clocks are not required and lock-wait delays are caught.
 */
export async function tryAcquireOrRenewLease(
  prisma: PrismaClient,
  matchId: string,
  ownerId: string,
  leaseDurationMs: number,
): Promise<SimulatorLeaseState | null> {
  const intervalSeconds = Math.max(1, leaseDurationMs / 1000);
  const rows = await prisma.$queryRaw<LeaseRow[]>`
    INSERT INTO simulator_leases (match_id, owner_id, fencing_epoch, lease_until, updated_at)
    VALUES (
      ${matchId},
      ${ownerId},
      1,
      clock_timestamp() + make_interval(secs => ${intervalSeconds}),
      clock_timestamp()
    )
    ON CONFLICT (match_id) DO UPDATE
    SET owner_id = EXCLUDED.owner_id,
        fencing_epoch = CASE
          WHEN simulator_leases.owner_id = EXCLUDED.owner_id
               AND simulator_leases.lease_until >= clock_timestamp()
            THEN simulator_leases.fencing_epoch
          ELSE simulator_leases.fencing_epoch + 1
        END,
        lease_until = clock_timestamp() + make_interval(secs => ${intervalSeconds}),
        updated_at = clock_timestamp()
    WHERE simulator_leases.owner_id = EXCLUDED.owner_id
       OR simulator_leases.lease_until < clock_timestamp()
    RETURNING match_id, owner_id, fencing_epoch, lease_until
  `;

  const row = rows[0];
  if (!row) return null;
  return {
    matchId: row.match_id,
    ownerId: row.owner_id,
    fencingEpoch: row.fencing_epoch,
    leaseUntil: row.lease_until,
  };
}

/**
 * Verifies lease ownership and fencing epoch INSIDE the delivery commit transaction.
 * MUST use clock_timestamp() rather than NOW()/CURRENT_TIMESTAMP: PostgreSQL freezes NOW()
 * at transaction BEGIN, so a tx that waited behind a row lock while its lease expired would
 * otherwise pass a stale NOW() check.
 *
 * Lock-order note: callers acquire `matches FOR UPDATE` before calling this `FOR SHARE` check,
 * reducing deadlock risk across delivery/lease paths (though future multi-row transactions must
 * maintain this discipline explicitly).
 */
export async function verifyLeaseInTransaction(
  tx: Prisma.TransactionClient,
  matchId: string,
  ownerId: string,
  fencingEpoch: bigint,
): Promise<boolean> {
  const rows = await tx.$queryRaw<Array<{ match_id: string }>>`
    SELECT match_id
    FROM simulator_leases
    WHERE match_id = ${matchId}
      AND owner_id = ${ownerId}
      AND fencing_epoch = ${fencingEpoch}
      AND lease_until > clock_timestamp()
    FOR SHARE
  `;
  return rows.length === 1;
}

/**
 * Releases the lease ONLY if both ownerId and fencingEpoch still match, preventing
 * a stale process from accidentally expiring a newer leader's active lease.
 */
export async function releaseLeaseIfOwned(
  prisma: PrismaClient,
  matchId: string,
  ownerId: string,
  fencingEpoch: bigint,
): Promise<boolean> {
  const affected = await prisma.$executeRaw`
    UPDATE simulator_leases
    SET lease_until = clock_timestamp(), updated_at = clock_timestamp()
    WHERE match_id = ${matchId}
      AND owner_id = ${ownerId}
      AND fencing_epoch = ${fencingEpoch}
  `;
  return affected > 0;
}
