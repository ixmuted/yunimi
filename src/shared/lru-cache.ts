interface CacheEntry<V> {
  value: V;
  expiresAt: number;
}

export class LruCache<K, V> {
  private readonly store = new Map<K, CacheEntry<V>>();
  private readonly maxSize: number;
  private readonly defaultTtlMs: number;

  constructor(maxSize: number, defaultTtlMs: number) {
    if (maxSize < 1) {
      throw new Error('LruCache maxSize must be >= 1');
    }
    this.maxSize = maxSize;
    this.defaultTtlMs = defaultTtlMs;
  }

  public get size(): number {
    return this.store.size;
  }

  public get(key: K): V | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;

    if (Date.now() > entry.expiresAt) {
      this.store.delete(key);
      return undefined;
    }

    // Refresh LRU recency
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value;
  }

  public has(key: K): boolean {
    return this.get(key) !== undefined;
  }

  public set(key: K, value: V, ttlMs: number = this.defaultTtlMs): void {
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxSize) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) {
        this.store.delete(oldestKey);
      }
    }

    this.store.set(key, {
      value,
      expiresAt: Date.now() + ttlMs,
    });
  }

  public delete(key: K): boolean {
    return this.store.delete(key);
  }

  public clear(): void {
    this.store.clear();
  }

  public sweepExpired(): number {
    const now = Date.now();
    let evicted = 0;
    for (const [key, entry] of this.store.entries()) {
      if (now > entry.expiresAt) {
        this.store.delete(key);
        evicted += 1;
      }
    }
    return evicted;
  }

  public evictFraction(fraction: number): number {
    const clamped = Math.max(0, Math.min(1, fraction));
    const target = Math.ceil(this.store.size * clamped);
    let removed = 0;
    for (const key of this.store.keys()) {
      if (removed >= target) break;
      this.store.delete(key);
      removed += 1;
    }
    return removed;
  }

  public keys(): IterableIterator<K> {
    return this.store.keys();
  }
}
