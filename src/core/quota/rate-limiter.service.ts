import { LIMITS } from '../../config/limits.config.js';
import { ConcurrencySemaphore } from '../../shared/async.helpers.js';
import { RateLimitError } from '../../shared/errors.js';

interface TokenBucket {
  tokens: number;
  lastRefillAt: number;
  lastTouchedAt: number;
}

export class RateLimiterService {
  private readonly buckets = new Map<string, TokenBucket>();
  private readonly llmSemaphore: ConcurrencySemaphore;

  constructor(
    private readonly maxBuckets: number = LIMITS.RATE_LIMIT.MAX_BUCKETS,
    private readonly idleTtlMs: number = LIMITS.RATE_LIMIT.IDLE_BUCKET_TTL_MS,
    maxConcurrentLlm: number = LIMITS.CONCURRENCY.MAX_GLOBAL_LLM_CALLS,
  ) {
    this.llmSemaphore = new ConcurrencySemaphore(maxConcurrentLlm);
  }

  private consumeBucket(
    key: string,
    capacity: number,
    windowMs: number,
    now: number,
  ): { allowed: boolean; retryAfterMs: number } {
    let bucket = this.buckets.get(key);
    const refillRate = capacity / windowMs;

    if (!bucket) {
      if (this.buckets.size >= this.maxBuckets) {
        const oldest = this.buckets.keys().next().value;
        if (oldest !== undefined) this.buckets.delete(oldest);
      }
      bucket = { tokens: capacity, lastRefillAt: now, lastTouchedAt: now };
    } else {
      const elapsed = Math.max(0, now - bucket.lastRefillAt);
      bucket.tokens = Math.min(capacity, bucket.tokens + elapsed * refillRate);
      bucket.lastRefillAt = now;
      bucket.lastTouchedAt = now;
      this.buckets.delete(key);
    }

    this.buckets.set(key, bucket);

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return { allowed: true, retryAfterMs: 0 };
    }

    const retryAfterMs = Math.ceil((1 - bucket.tokens) / refillRate);
    return { allowed: false, retryAfterMs };
  }

  /** Fast synchronous non-mutating check for gateway burst shedding before normalization. */
  isUserLimited(userId: string): boolean {
    const bucket = this.buckets.get(`u:${userId}`);
    if (!bucket) return false;
    const now = Date.now();
    const refillRate = LIMITS.RATE_LIMIT.USER_MAX_MESSAGES / LIMITS.RATE_LIMIT.USER_WINDOW_MS;
    const available = Math.min(
      LIMITS.RATE_LIMIT.USER_MAX_MESSAGES,
      bucket.tokens + Math.max(0, now - bucket.lastRefillAt) * refillRate,
    );
    return available < 1;
  }

  consume(userId: string, guildId: string | null, now: number = Date.now()): void {
    const userRes = this.consumeBucket(
      `u:${userId}`,
      LIMITS.RATE_LIMIT.USER_MAX_MESSAGES,
      LIMITS.RATE_LIMIT.USER_WINDOW_MS,
      now,
    );
    if (!userRes.allowed) {
      throw new RateLimitError({ scope: 'user', retryAfterMs: userRes.retryAfterMs });
    }

    if (guildId) {
      const guildRes = this.consumeBucket(
        `g:${guildId}`,
        LIMITS.RATE_LIMIT.GUILD_MAX_MESSAGES,
        LIMITS.RATE_LIMIT.GUILD_WINDOW_MS,
        now,
      );
      if (!guildRes.allowed) {
        throw new RateLimitError({ scope: 'guild', retryAfterMs: guildRes.retryAfterMs });
      }
    }
  }

  async withLlmSlot<T>(task: () => Promise<T>): Promise<T> {
    return this.llmSemaphore.run(task);
  }

  sweep(idleMs: number = this.idleTtlMs, maxEntries: number = this.maxBuckets): number {
    const now = Date.now();
    let evicted = 0;

    for (const [key, bucket] of this.buckets.entries()) {
      if (now - bucket.lastTouchedAt > idleMs) {
        this.buckets.delete(key);
        evicted += 1;
      }
    }

    while (this.buckets.size > maxEntries) {
      const oldest = this.buckets.keys().next().value;
      if (oldest === undefined) break;
      this.buckets.delete(oldest);
      evicted += 1;
    }

    return evicted;
  }

  get bucketCount(): number {
    return this.buckets.size;
  }

  get activeLlmCalls(): number {
    return this.llmSemaphore.activeCount;
  }
}
