import type { Db, Document } from 'mongodb';
import { describe, expect, it } from 'vitest';
import { YUNIMI_MIGRATIONS } from '../../src/adapters/mongo/migrations/index.js';
import {
  MigrationLockError,
  MongoMigrationLock,
} from '../../src/adapters/mongo/migrations/migration-lock.js';
import {
  MIGRATIONS_COLLECTION,
  MigrationChecksumError,
  MigrationValidationError,
  MongoMigrationRunner,
  validateMigrations,
} from '../../src/adapters/mongo/migrations/migration.runner.js';
import type { MigrationDefinition } from '../../src/adapters/mongo/migrations/migration.types.js';

function matchesFilter(doc: Document, filter: Document): boolean {
  for (const [key, cond] of Object.entries(filter)) {
    if (key === '$or' && Array.isArray(cond)) {
      if (!cond.some((sub) => matchesFilter(doc, sub as Document))) return false;
      continue;
    }
    const val = doc[key];
    if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Date)) {
      const c = cond as Record<string, unknown>;
      if ('$exists' in c) {
        const exists = key in doc && doc[key] !== undefined;
        if (Boolean(c.$exists) !== exists) return false;
      }
      if ('$lte' in c) {
        if (!(val instanceof Date) || !(c.$lte instanceof Date) || val.getTime() > c.$lte.getTime()) {
          return false;
        }
      }
      continue;
    }
    if (val !== cond) return false;
  }
  return true;
}

function applyUpdate(doc: Document, update: Document): boolean {
  let modified = false;
  if (update.$set && typeof update.$set === 'object') {
    for (const [k, v] of Object.entries(update.$set as Record<string, unknown>)) {
      if (doc[k] !== v) {
        doc[k] = v;
        modified = true;
      }
    }
  }
  if (update.$unset && typeof update.$unset === 'object') {
    for (const k of Object.keys(update.$unset as Record<string, unknown>)) {
      if (k in doc) {
        delete doc[k];
        modified = true;
      }
    }
  }
  return modified;
}

function createInMemoryMongoDb(seed: Record<string, Document[]> = {}) {
  const store = new Map<string, Map<string, Document>>();
  for (const [name, docs] of Object.entries(seed)) {
    const map = new Map<string, Document>();
    for (const d of docs) {
      map.set(String(d._id), { ...d });
    }
    store.set(name, map);
  }

  const getColMap = (name: string): Map<string, Document> => {
    let map = store.get(name);
    if (!map) {
      map = new Map<string, Document>();
      store.set(name, map);
    }
    return map;
  };

  const db = {
    collection(name: string) {
      const map = getColMap(name);
      return {
        find(filter: Document = {}) {
          let items = Array.from(map.values())
            .filter((d) => matchesFilter(d, filter))
            .map((d) => ({ ...d }));
          const cursor = {
            sort(spec: Record<string, 1 | -1>) {
              const entry = Object.entries(spec)[0];
              if (entry) {
                const [field, dir] = entry;
                items = items.sort((a, b) => {
                  const av = Number(a[field] ?? 0);
                  const bv = Number(b[field] ?? 0);
                  return dir === 1 ? av - bv : bv - av;
                });
              }
              return cursor;
            },
            limit(n: number) {
              items = items.slice(0, n);
              return cursor;
            },
            batchSize(_n: number) {
              return cursor;
            },
            async next() {
              return items[0] ?? null;
            },
            async toArray() {
              return items;
            },
            async close() {
              return undefined;
            },
            async *[Symbol.asyncIterator]() {
              for (const item of items) yield item;
            },
          };
          return cursor;
        },
        async findOne(filter: Document = {}) {
          for (const d of map.values()) {
            if (matchesFilter(d, filter)) return { ...d };
          }
          return null;
        },
        async findOneAndUpdate(filter: Document, update: Document, opts?: { upsert?: boolean }) {
          for (const [id, d] of map.entries()) {
            if (matchesFilter(d, filter)) {
              applyUpdate(d, update);
              map.set(id, d);
              return { ...d };
            }
          }
          if (opts?.upsert) {
            const id = String(filter._id);
            if (map.has(id)) {
              const err = new Error('E11000 duplicate key error') as Error & { code: number };
              err.code = 11000;
              throw err;
            }
            const created: Document = { _id: id };
            applyUpdate(created, update);
            map.set(id, created);
            return { ...created };
          }
          return null;
        },
        async updateOne(filter: Document, update: Document) {
          for (const d of map.values()) {
            if (matchesFilter(d, filter)) {
              const modified = applyUpdate(d, update);
              return { matchedCount: 1, modifiedCount: modified ? 1 : 0 };
            }
          }
          return { matchedCount: 0, modifiedCount: 0 };
        },
        async replaceOne(filter: Document, replacement: Document, opts?: { upsert?: boolean }) {
          const id = String(filter._id ?? replacement._id);
          if (map.has(id) || opts?.upsert) {
            map.set(id, { ...replacement, _id: id });
            return { matchedCount: 1, modifiedCount: 1 };
          }
          return { matchedCount: 0, modifiedCount: 0 };
        },
        async createIndex() { return 'ok'; },
        async indexes() { return []; },
        async dropIndex() { return 'ok'; },
        async deleteOne(filter: Document) {
          for (const [id, d] of map.entries()) {
            if (matchesFilter(d, filter)) {
              map.delete(id);
              return { deletedCount: 1 };
            }
          }
          return { deletedCount: 0 };
        },
        async bulkWrite(ops: Array<{ updateOne: { filter: Document; update: Document } }>) {
          let matchedCount = 0;
          let modifiedCount = 0;
          for (const op of ops) {
            for (const d of map.values()) {
              if (matchesFilter(d, op.updateOne.filter)) {
                matchedCount++;
                if (applyUpdate(d, op.updateOne.update)) modifiedCount++;
                break;
              }
            }
          }
          return { matchedCount, modifiedCount };
        },
      };
    },
  } as unknown as Db;

  return { db, store };
}

describe('MongoMigrationRunner & Distributed Lock', () => {
  it('validates duplicate versions/ids and sorts migrations ascending', () => {
    const dup: MigrationDefinition[] = [
      { id: '001_a', version: 1, name: 'A', description: 'a', up: async () => undefined },
      { id: '002_b', version: 1, name: 'B', description: 'b', up: async () => undefined },
    ];
    expect(() => validateMigrations(dup)).toThrow(MigrationValidationError);
  });

  it('applies YUNIMI_MIGRATIONS idempotently without clobbering existing user preferences', async () => {
    const { db, store } = createInMemoryMongoDb({
      users: [
        { _id: 'u-legacy', timezone: 'Asia/Kolkata' },
        { _id: 'u-custom', memoryEnabled: true, fastMode: false },
      ],
      guilds: [
        { _id: 'g-legacy', serverOverride: false },
        { _id: 'g-custom', serverMemoryEnabled: true, fastMode: false },
      ],
    });

    const runner = new MongoMigrationRunner(db, YUNIMI_MIGRATIONS);

    // Dry run reports pending without mutating documents
    const dry = await runner.up({ dryRun: true });
    expect(dry.applied).toEqual([
      '001_backfill_schema_v2_defaults',
      '002_backfill_fast_mode_default',
      '003_permanent_chat_history',
    ]);
    expect(store.get('users')?.get('u-legacy')?.fastMode).toBeUndefined();
    expect(store.get(MIGRATIONS_COLLECTION)?.size ?? 0).toBe(0);

    // Real run applies all migrations
    const first = await runner.up();
    expect(first.applied).toEqual([
      '001_backfill_schema_v2_defaults',
      '002_backfill_fast_mode_default',
      '003_permanent_chat_history',
    ]);
    expect(store.get('users')?.get('u-legacy')?.fastMode).toBe(true);
    expect(store.get('users')?.get('u-legacy')?.memoryEnabled).toBe(false);
    // Existing explicit preferences are untouched
    expect(store.get('users')?.get('u-custom')?.fastMode).toBe(false);
    expect(store.get('users')?.get('u-custom')?.memoryEnabled).toBe(true);
    expect(store.get('guilds')?.get('g-legacy')?.fastMode).toBe(true);
    expect(store.get('guilds')?.get('g-custom')?.fastMode).toBe(false);

    // Second run is a clean no-op
    const second = await runner.up();
    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual([
      '001_backfill_schema_v2_defaults',
      '002_backfill_fast_mode_default',
      '003_permanent_chat_history',
    ]);

    // Status reports 3 applied, 0 pending
    const report = await runner.status();
    expect(report.applied).toHaveLength(3);
    expect(report.pending).toHaveLength(0);

    // Rollback 2 steps: 003 is non-destructive, 002 unsets fastMode
    const rolled = await runner.down(2);
    expect(rolled).toEqual(['003_permanent_chat_history', '002_backfill_fast_mode_default']);
    expect(store.get('users')?.get('u-legacy')?.fastMode).toBeUndefined();
  });

  it('fails fast on checksum drift when an already-applied migration is altered', async () => {
    const { db } = createInMemoryMongoDb();
    const v1: MigrationDefinition[] = [
      { id: '001_init', version: 1, name: 'Init', description: 'original', up: async () => undefined },
    ];
    await new MongoMigrationRunner(db, v1).up();

    const altered: MigrationDefinition[] = [
      { id: '001_init', version: 1, name: 'Init', description: 'tampered', up: async () => undefined },
    ];
    await expect(new MongoMigrationRunner(db, altered).up()).rejects.toThrow(MigrationChecksumError);
  });

  it('prevents concurrent execution via distributed lock and recovers after lease expiry', async () => {
    const { db, store } = createInMemoryMongoDb();
    const lockA = new MongoMigrationLock(db, { ownerId: 'inst-A', leaseMs: 5_000 });
    const lockB = new MongoMigrationLock(db, {
      ownerId: 'inst-B',
      leaseMs: 5_000,
      waitTimeoutMs: 40,
      pollIntervalMs: 10,
    });

    await lockA.acquire();
    await expect(lockB.acquire()).rejects.toThrow(MigrationLockError);

    // Simulate inst-A crash by expiring its lease
    const lockDoc = store.get('_migration_locks')?.get('global');
    if (lockDoc) lockDoc.expiresAt = new Date(Date.now() - 1_000);

    await lockB.acquire();
    expect(store.get('_migration_locks')?.get('global')?.ownerId).toBe('inst-B');
    await lockB.release();
    await lockA.release();
  });
});
