import { createHash } from 'node:crypto';
import type { AnyBulkWriteOperation, Db, Document, Filter, UpdateFilter } from 'mongodb';
import { logger } from '../../../shared/logger.js';
import { MongoMigrationLock, type MigrationLockOptions } from './migration-lock.js';
import type {
  BatchUpdateOptions,
  MigrationContext,
  MigrationDefinition,
  MigrationRecord,
  MigrationRunSummary,
  MigrationStatusReport,
  MigrationStepStats,
} from './migration.types.js';

export const MIGRATIONS_COLLECTION = '_migrations';

export class MigrationChecksumError extends Error {
  constructor(
    public readonly migrationId: string,
    public readonly expectedChecksum: string,
    public readonly actualChecksum: string,
  ) {
    super(
      `Migration checksum mismatch for "${migrationId}": expected ${expectedChecksum}, got ${actualChecksum}. Never edit an already-applied migration — create a new versioned migration instead.`,
    );
    this.name = 'MigrationChecksumError';
  }
}

export class MigrationValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MigrationValidationError';
  }
}

export function computeMigrationChecksum(migration: MigrationDefinition): string {
  const payload =
    migration.checksumSeed ??
    `${migration.id}|v${migration.version}|${migration.name}|${migration.description}`;
  return createHash('sha256').update(payload).digest('hex');
}

export function validateMigrations(migrations: readonly MigrationDefinition[]): MigrationDefinition[] {
  const seenIds = new Set<string>();
  const seenVersions = new Set<number>();

  for (const m of migrations) {
    if (!m.id.trim()) {
      throw new MigrationValidationError('Migration id cannot be empty');
    }
    if (!Number.isInteger(m.version) || m.version <= 0) {
      throw new MigrationValidationError(`Migration "${m.id}" version must be a positive integer`);
    }
    if (seenIds.has(m.id)) {
      throw new MigrationValidationError(`Duplicate migration id "${m.id}"`);
    }
    if (seenVersions.has(m.version)) {
      throw new MigrationValidationError(`Duplicate migration version ${m.version} ("${m.id}")`);
    }
    seenIds.add(m.id);
    seenVersions.add(m.version);
  }

  return [...migrations].sort((a, b) => a.version - b.version);
}

export interface MigrationRunnerOptions {
  lockOptions?: MigrationLockOptions;
  /** Default false: fail fast if an already-applied migration's checksum changed. */
  allowChecksumDrift?: boolean;
  /** Default false: simulate cursor scans without writing to MongoDB. */
  dryRun?: boolean;
}

export class MongoMigrationRunner {
  private readonly migrations: readonly MigrationDefinition[];

  constructor(
    private readonly db: Db,
    migrations: readonly MigrationDefinition[],
  ) {
    this.migrations = validateMigrations(migrations);
  }

  private createContext(dryRun: boolean): MigrationContext {
    const db = this.db;
    return {
      db,
      dryRun,
      async batchUpdate<T extends Document = Document>(
        collectionName: string,
        filter: Filter<T>,
        update: UpdateFilter<T>,
        options: BatchUpdateOptions = {},
      ): Promise<Required<MigrationStepStats>> {
        const batchSize = Math.max(1, options.batchSize ?? 100);
        const batchDelayMs = Math.max(0, options.batchDelayMs ?? 50);
        const col = db.collection<T>(collectionName);

        let matched = 0;
        let modified = 0;
        let batches = 0;
        let pendingIds: unknown[] = [];

        const flushBatch = async (): Promise<void> => {
          if (pendingIds.length === 0) return;
          const ids = pendingIds;
          pendingIds = [];
          batches++;

          if (dryRun) {
            matched += ids.length;
            return;
          }

          const ops: AnyBulkWriteOperation<T>[] = ids.map((id) => ({
            updateOne: {
              filter: { _id: id, ...filter } as Filter<T>,
              update,
            },
          }));
          const res = await col.bulkWrite(ops, { ordered: false });
          matched += res.matchedCount;
          modified += res.modifiedCount;

          if (batchDelayMs > 0) {
            await new Promise((r) => setTimeout(r, batchDelayMs));
          }
        };

        const cursor = col.find(filter, { projection: { _id: 1 }, batchSize });
        try {
          for await (const doc of cursor) {
            pendingIds.push(doc._id);
            if (pendingIds.length >= batchSize) {
              await flushBatch();
            }
          }
          await flushBatch();
        } finally {
          await cursor.close();
        }

        return { matched, modified, batches };
      },
    };
  }

  async status(): Promise<MigrationStatusReport> {
    const records = await this.db
      .collection<MigrationRecord>(MIGRATIONS_COLLECTION)
      .find({})
      .sort({ version: 1 })
      .toArray();

    const appliedById = new Map<string, MigrationRecord>();
    const failed: MigrationRecord[] = [];
    for (const r of records) {
      if (r.status === 'applied') appliedById.set(r._id, r);
      else if (r.status === 'failed') failed.push(r);
    }

    const pending = this.migrations
      .filter((m) => !appliedById.has(m.id))
      .map(({ id, version, name, description }) => ({ id, version, name, description }));

    return {
      applied: Array.from(appliedById.values()),
      pending,
      failed,
    };
  }

  async up(options: MigrationRunnerOptions = {}): Promise<MigrationRunSummary> {
    const dryRun = Boolean(options.dryRun);
    const allowChecksumDrift = Boolean(options.allowChecksumDrift);
    const lock = new MongoMigrationLock(this.db, options.lockOptions);
    const totalT0 = Date.now();
    const applied: string[] = [];
    const skipped: string[] = [];

    await lock.acquire();
    try {
      const col = this.db.collection<MigrationRecord>(MIGRATIONS_COLLECTION);
      const existingDocs = await col.find({}).toArray();
      const existingById = new Map(existingDocs.map((d) => [d._id, d]));

      // Verify checksums of all previously applied migrations before applying anything new
      for (const m of this.migrations) {
        const rec = existingById.get(m.id);
        if (rec && rec.status === 'applied') {
          const currentChecksum = computeMigrationChecksum(m);
          if (!allowChecksumDrift && rec.checksum !== currentChecksum) {
            throw new MigrationChecksumError(m.id, rec.checksum, currentChecksum);
          }
          skipped.push(m.id);
        }
      }

      const ctx = this.createContext(dryRun);
      for (const m of this.migrations) {
        const rec = existingById.get(m.id);
        if (rec && rec.status === 'applied') continue;

        const stepT0 = Date.now();
        const checksum = computeMigrationChecksum(m);
        logger.info(
          { migrationId: m.id, version: m.version, dryRun },
          `Running migration: ${m.name}`,
        );

        try {
          const stats = (await m.up(ctx)) ?? undefined;
          const durationMs = Date.now() - stepT0;

          if (!dryRun) {
            await col.replaceOne(
              { _id: m.id },
              {
                version: m.version,
                name: m.name,
                description: m.description,
                checksum,
                status: 'applied',
                appliedAt: new Date(),
                durationMs,
                instanceId: lock.ownerId,
                stats,
              },
              { upsert: true },
            );
          }

          applied.push(m.id);
          logger.info(
            { migrationId: m.id, version: m.version, durationMs, stats, dryRun },
            `Migration completed: ${m.name}`,
          );
        } catch (err) {
          const durationMs = Date.now() - stepT0;
          const errorMessage = err instanceof Error ? err.message : String(err);

          if (!dryRun) {
            await col
              .replaceOne(
                { _id: m.id },
                {
                  version: m.version,
                  name: m.name,
                  description: m.description,
                  checksum,
                  status: 'failed',
                  appliedAt: new Date(),
                  durationMs,
                  instanceId: lock.ownerId,
                  error: errorMessage,
                },
                { upsert: true },
              )
              .catch(() => undefined);
          }

          logger.error(
            { err, migrationId: m.id, version: m.version, durationMs },
            `Migration failed: ${m.name}`,
          );
          throw err;
        }
      }

      return {
        applied,
        skipped,
        dryRun,
        totalDurationMs: Date.now() - totalT0,
      };
    } finally {
      await lock.release();
    }
  }

  async down(steps = 1, options: MigrationRunnerOptions = {}): Promise<string[]> {
    const dryRun = Boolean(options.dryRun);
    const lock = new MongoMigrationLock(this.db, options.lockOptions);
    const rolledBack: string[] = [];

    await lock.acquire();
    try {
      const col = this.db.collection<MigrationRecord>(MIGRATIONS_COLLECTION);
      const appliedDocs = await col
        .find({ status: 'applied' })
        .sort({ version: -1 })
        .limit(Math.max(1, steps))
        .toArray();

      const byId = new Map(this.migrations.map((m) => [m.id, m]));
      const ctx = this.createContext(dryRun);

      for (const rec of appliedDocs) {
        const def = byId.get(rec._id);
        if (!def || !def.down) {
          throw new MigrationValidationError(
            `Migration "${rec._id}" does not define a down() rollback handler`,
          );
        }

        const stepT0 = Date.now();
        await def.down(ctx);
        const durationMs = Date.now() - stepT0;

        if (!dryRun) {
          await col.updateOne(
            { _id: rec._id },
            {
              $set: {
                status: 'rolled_back',
                durationMs,
                appliedAt: new Date(),
                instanceId: lock.ownerId,
              },
            },
          );
        }

        rolledBack.push(rec._id);
        logger.info({ migrationId: rec._id, durationMs, dryRun }, 'Migration rolled back');
      }

      return rolledBack;
    } finally {
      await lock.release();
    }
  }
}
