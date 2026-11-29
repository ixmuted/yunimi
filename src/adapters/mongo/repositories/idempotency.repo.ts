import { LIMITS } from '../../../config/limits.config.js';
import type { IIdempotencyRepository } from '../../../core/ports/storage.port.js';
import { LruCache } from '../../../shared/lru-cache.js';
import type { MongoConnection } from '../mongo.connection.js';

interface IdempotencyDoc {
  _id: string;
  createdAt: Date;
}

export class MongoIdempotencyRepository implements IIdempotencyRepository {
  private readonly hotCache: LruCache<string, true>;

  constructor(private readonly mongo: MongoConnection) {
    this.hotCache = new LruCache(
      LIMITS.CACHE.IDEMPOTENCY_MAX_ENTRIES,
      LIMITS.CACHE.IDEMPOTENCY_TTL_MS,
    );
  }

  async tryAcquire(key: string): Promise<boolean> {
    if (this.hotCache.has(key)) {
      return false;
    }
    this.hotCache.set(key, true);

    const db = this.mongo.getDb();
    if (!db) return true;

    try {
      await db.collection<IdempotencyDoc>('idempotency').insertOne({
        _id: key,
        createdAt: new Date(),
      });
      return true;
    } catch (err) {
      const code = (err as { code?: number } | null)?.code;
      if (code === 11000) {
        return false;
      }
      // On transient DB error, allow processing once (hotCache still guards local dupes)
      return true;
    }
  }

  sweepCache(): number {
    return this.hotCache.sweepExpired();
  }

  clearCache(): void {
    this.hotCache.clear();
  }

  getCacheSize(): number {
    return this.hotCache.size;
  }
}
