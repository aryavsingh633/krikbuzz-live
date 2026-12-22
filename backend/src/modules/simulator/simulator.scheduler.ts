import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '../../generated/prisma/client.js';
import { releaseLeaseIfOwned, tryAcquireOrRenewLease } from './simulator.lease.js';
import { LeaseLostError, type SimulatorService } from './simulator.service.js';
import type { SimulatorLeaseState, SimulatorMetrics } from './simulator.types.js';

export interface SimulatorSchedulerOptions {
  matchId: string;
  intervalMs: number;
  leaseDurationMs: number;
  leaseRenewIntervalMs: number;
  ownerId?: string;
}

/**
 * Non-overlapping always-live scheduler for a single match.
 * Chains setTimeout AFTER each asynchronous tick finishes — never permits overlapping
 * setInterval transactions, never creates catch-up bursts after outages, and coordinates
 * exclusive leadership via PostgreSQL leases + fencing epochs.
 */
export class SimulatorScheduler {
  readonly ownerId: string;
  private running = false;
  private tickTimer: NodeJS.Timeout | null = null;
  private renewTimer: NodeJS.Timeout | null = null;
  private inFlightTick: Promise<void> | null = null;
  private currentLease: SimulatorLeaseState | null = null;
  private backoffMs = 0;

  private committedDeliveries = 0;
  private failedTransactions = 0;
  private consecutiveFailures = 0;
  private leaseOwnershipChanges = 0;
  private cadenceViolationsOver3s = 0;
  private lastCommitAtMs: number | null = null;
  private lastIntervalMs: number | null = null;
  private minIntervalMs: number | null = null;
  private maxIntervalMs: number | null = null;
  private lastTxDurationMs: number | null = null;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly service: SimulatorService,
    private readonly options: SimulatorSchedulerOptions,
  ) {
    this.ownerId = options.ownerId ?? randomUUID();
  }

  getMetrics(): SimulatorMetrics {
    return {
      ownerId: this.ownerId,
      isLeader: this.currentLease !== null,
      fencingEpoch: this.currentLease ? this.currentLease.fencingEpoch.toString() : null,
      committedDeliveries: this.committedDeliveries,
      failedTransactions: this.failedTransactions,
      consecutiveFailures: this.consecutiveFailures,
      leaseOwnershipChanges: this.leaseOwnershipChanges,
      cadenceViolationsOver3s: this.cadenceViolationsOver3s,
      lastCommitAtMs: this.lastCommitAtMs,
      lastIntervalMs: this.lastIntervalMs,
      minIntervalMs: this.minIntervalMs,
      maxIntervalMs: this.maxIntervalMs,
      lastTxDurationMs: this.lastTxDurationMs,
    };
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    console.log(
      `[simulator] Starting scheduler match=${this.options.matchId} owner=${this.ownerId} intervalMs=${this.options.intervalMs} leaseMs=${this.options.leaseDurationMs}`,
    );

    this.renewTimer = setInterval(() => {
      void this.renewLeaseSafely();
    }, this.options.leaseRenewIntervalMs);
    this.renewTimer.unref();

    // Schedule first tick immediately so live feeds start right after boot.
    this.scheduleNextTick(0);
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;

    if (this.tickTimer) {
      clearTimeout(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.renewTimer) {
      clearInterval(this.renewTimer);
      this.renewTimer = null;
    }

    if (this.inFlightTick) {
      await this.inFlightTick;
    }

    if (this.currentLease) {
      const { ownerId, fencingEpoch } = this.currentLease;
      this.currentLease = null;
      try {
        await releaseLeaseIfOwned(this.prisma, this.options.matchId, ownerId, fencingEpoch);
        console.log(
          `[simulator] Released lease match=${this.options.matchId} owner=${ownerId} epoch=${fencingEpoch.toString()}`,
        );
      } catch (err) {
        console.error(
          '[simulator] Failed to release lease on shutdown:',
          err instanceof Error ? err.message : 'Unknown error',
        );
      }
    }
  }

  private scheduleNextTick(delayMs: number): void {
    if (!this.running) return;
    this.tickTimer = setTimeout(() => {
      this.tickTimer = null;
      this.inFlightTick = this.runSingleTick()
        .catch(() => undefined)
        .finally(() => {
          this.inFlightTick = null;
        });
    }, Math.max(0, delayMs));
    this.tickTimer.unref();
  }

  private async renewLeaseSafely(): Promise<void> {
    if (!this.running || !this.currentLease) return;
    try {
      const renewed = await tryAcquireOrRenewLease(
        this.prisma,
        this.options.matchId,
        this.ownerId,
        this.options.leaseDurationMs,
      );
      if (!renewed) {
        console.warn(
          `[simulator] Lost lease during renewal match=${this.options.matchId} owner=${this.ownerId}`,
        );
        this.currentLease = null;
        this.service.invalidateCache();
        return;
      }
      if (this.currentLease.fencingEpoch !== renewed.fencingEpoch) {
        this.leaseOwnershipChanges += 1;
        console.log(
          `[simulator] Lease re-acquired match=${this.options.matchId} owner=${this.ownerId} epoch=${renewed.fencingEpoch.toString()}`,
        );
        this.service.invalidateCache();
      }
      this.currentLease = renewed;
    } catch (err) {
      console.error(
        `[simulator] Lease renewal error match=${this.options.matchId}:`,
        err instanceof Error ? err.message : 'Unknown error',
      );
    }
  }

  private async runSingleTick(): Promise<void> {
    if (!this.running) return;
    const tickStartMs = Date.now();

    try {
      const lease = await tryAcquireOrRenewLease(
        this.prisma,
        this.options.matchId,
        this.ownerId,
        this.options.leaseDurationMs,
      );

      if (!lease) {
        if (this.currentLease !== null) {
          console.warn(
            `[simulator] Lease held by another owner; standing by match=${this.options.matchId}`,
          );
          this.currentLease = null;
          this.service.invalidateCache();
        }
        this.scheduleNextTick(this.options.leaseRenewIntervalMs);
        return;
      }

      if (
        this.currentLease === null ||
        this.currentLease.fencingEpoch !== lease.fencingEpoch
      ) {
        this.leaseOwnershipChanges += 1;
        console.log(
          `[simulator] Acquired lease match=${this.options.matchId} owner=${this.ownerId} epoch=${lease.fencingEpoch.toString()}`,
        );
        this.currentLease = lease;
        await this.service.recover();
      } else {
        this.currentLease = lease;
      }

      const result = await this.service.stepDelivery({
        lease: { ownerId: this.ownerId, fencingEpoch: lease.fencingEpoch },
      });

      const commitTimeMs = Date.now();
      this.committedDeliveries += 1;
      this.lastTxDurationMs = result.txDurationMs;

      if (this.lastCommitAtMs !== null) {
        const intervalMs = commitTimeMs - this.lastCommitAtMs;
        this.lastIntervalMs = intervalMs;
        this.minIntervalMs =
          this.minIntervalMs === null ? intervalMs : Math.min(this.minIntervalMs, intervalMs);
        this.maxIntervalMs =
          this.maxIntervalMs === null ? intervalMs : Math.max(this.maxIntervalMs, intervalMs);
        if (intervalMs > 3_000) {
          this.cadenceViolationsOver3s += 1;
          console.warn(
            `[simulator] Cadence violation: gap=${intervalMs}ms (>3000ms) seq=${result.event.seq} match=${this.options.matchId}`,
          );
        }
      }
      this.lastCommitAtMs = commitTimeMs;

      if (this.consecutiveFailures > 0) {
        console.log(
          `[simulator] Recovered after ${this.consecutiveFailures} failed tick(s) match=${this.options.matchId}`,
        );
        this.consecutiveFailures = 0;
        this.backoffMs = 0;
      }

      if (result.nextInningsCreated) {
        console.log(
          `[simulator] Innings 1 completed cycle=${result.event.cycleNumber} seq=${result.event.seq}; started Innings 2`,
        );
      }
      if (result.nextCycleCreated) {
        console.log(
          `[simulator] Cycle ${result.event.cycleNumber} completed (${result.event.matchResult?.status ?? 'DONE'}) seq=${result.event.seq}; started Cycle ${result.event.cycleNumber + 1}`,
        );
      }

      // Monotonic next-tick delay (subtract elapsed tick time so normal cadence stays tightly near intervalMs).
      const elapsedMs = Date.now() - tickStartMs;
      const nextDelayMs = Math.max(50, this.options.intervalMs - elapsedMs);
      this.scheduleNextTick(nextDelayMs);
    } catch (err) {
      if (err instanceof LeaseLostError) {
        console.warn(`[simulator] ${err.message}`);
        this.currentLease = null;
        this.service.invalidateCache();
        this.scheduleNextTick(this.options.leaseRenewIntervalMs);
        return;
      }

      this.failedTransactions += 1;
      this.consecutiveFailures += 1;
      this.backoffMs = this.backoffMs === 0 ? 1_000 : Math.min(5_000, this.backoffMs * 2);
      console.error(
        `[simulator] Tick failed (${this.consecutiveFailures} consecutive, retry in ${this.backoffMs}ms):`,
        err instanceof Error ? err.message : 'Unknown error',
      );
      this.scheduleNextTick(this.backoffMs);
    }
  }
}
