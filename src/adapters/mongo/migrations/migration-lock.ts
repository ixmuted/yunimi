import { randomUUID } from 'node:crypto';
import type { Db } from 'mongodb';
import { logger } from '../../../shared/logger.js';
import type { MigrationLockDoc } from './migration.types.js';

const LOCK_COLLECTION = '_migration_locks';
const GLOBAL_LOCK_ID = 'global';
const DEFAULT_LEASE_MS = 5 * 60_000;
const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
const POLL_INTERVAL_MS = 500;

export class MigrationLockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MigrationLockError';
  }
}

export interface MigrationLockOptions {
  ownerId?: string;
  leaseMs?: number;
  waitTimeoutMs?: number;
  pollIntervalMs?: number;
}

/**
 * Lease-based distributed lock backed by MongoDB atomic conditional upserts.
 * Prevents concurrent instances (e.g. rolling deploys) from running migrations
 * at the same time while auto-expiring if an instance crashes mid-migration.
 */
export class MongoMigrationLock {
  readonly ownerId: string;
  private readonly leaseMs: number;
  private readonly waitTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private held = false;

  constructor(
    private readonly db: Db,
    options: MigrationLockOptions = {},
  ) {
    this.ownerId = options.ownerId ?? `${process.pid}:${randomUUID().slice(0, 8)}`;
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    this.waitTimeoutMs = options.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;
  }

  async acquire(): Promise<void> {
    const deadline = Date.now() + this.waitTimeoutMs;
    const col = this.db.collection<MigrationLockDoc>(LOCK_COLLECTION);

    while (true) {
      const now = new Date();
      const expiresAt = new Date(now.getTime() + this.leaseMs);

      try {
        const res = await col.findOneAndUpdate(
          {
            _id: GLOBAL_LOCK_ID,
            $or: [{ expiresAt: { $lte: now } }, { ownerId: this.ownerId }],
          },
          {
            $set: {
              ownerId: this.ownerId,
              acquiredAt: now,
              expiresAt,
            },
          },
          { upsert: true, returnDocument: 'after' },
        );

        if (res && res.ownerId === this.ownerId) {
          this.held = true;
          this.startHeartbeat();
          return;
        }
      } catch (err) {
        // E11000 duplicate key means another instance holds a non-expired lock
        const code = (err as { code?: number } | null)?.code;
        if (code !== 11000) {
          throw err;
        }
      }

      if (Date.now() >= deadline) {
        const holder = await col.findOne({ _id: GLOBAL_LOCK_ID }).catch(() => null);
        throw new MigrationLockError(
          `Timed out waiting for migration lock (held by ${holder?.ownerId ?? 'unknown'} until ${holder?.expiresAt?.toISOString() ?? 'unknown'})`,
        );
      }

      await new Promise((r) => setTimeout(r, this.pollIntervalMs));
    }
  }

  async release(): Promise<void> {
    this.stopHeartbeat();
    if (!this.held) return;
    this.held = false;

    try {
      await this.db
        .collection<MigrationLockDoc>(LOCK_COLLECTION)
        .deleteOne({ _id: GLOBAL_LOCK_ID, ownerId: this.ownerId });
    } catch (err) {
      logger.warn({ err, ownerId: this.ownerId }, 'Failed to release migration lock cleanly');
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    const renewEveryMs = Math.max(1_000, Math.floor(this.leaseMs / 3));
    this.heartbeatTimer = setInterval(() => {
      if (!this.held) return;
      const nextExpiry = new Date(Date.now() + this.leaseMs);
      void this.db
        .collection<MigrationLockDoc>(LOCK_COLLECTION)
        .updateOne(
          { _id: GLOBAL_LOCK_ID, ownerId: this.ownerId },
          { $set: { expiresAt: nextExpiry } },
        )
        .catch((err) => {
          logger.warn({ err, ownerId: this.ownerId }, 'Failed to renew migration lock lease');
        });
    }, renewEveryMs);
    this.heartbeatTimer.unref();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }
}
