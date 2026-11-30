import { LIMITS } from '../../config/limits.config.js';

/**
 * Shared per-turn memory deadline.
 * Every memory loader (user, guild, episodic, file search) races against the SAME
 * remaining budget so total memory work before the LLM call is strictly hard-capped.
 */
export class MemoryDeadline {
  public readonly startedAt: number;
  public readonly expiresAt: number;
  private expiredHit = false;

  constructor(
    public readonly budgetMs: number = LIMITS.MEMORY_V2.PREFETCH_TIMEOUT_MS,
    now: number = Date.now(),
  ) {
    this.startedAt = now;
    this.expiresAt = now + Math.max(1, budgetMs);
  }

  elapsedMs(now: number = Date.now()): number {
    return Math.max(0, now - this.startedAt);
  }

  remainingMs(now: number = Date.now()): number {
    return Math.max(0, this.expiresAt - now);
  }

  isExpired(now: number = Date.now()): boolean {
    if (now >= this.expiresAt) {
      this.expiredHit = true;
      return true;
    }
    return false;
  }

  get didExpire(): boolean {
    return this.expiredHit;
  }

  /**
   * Races `promise` against the remaining deadline budget.
   * On expiry (or rejection), invokes `buildFallback()` lazily and returns its value.
   */
  race<T>(promise: Promise<T>, buildFallback: () => T): Promise<T> {
    const rem = this.remainingMs();
    if (rem <= 0) {
      this.expiredHit = true;
      // Attach a noop catch so the underlying promise never causes an unhandled rejection
      promise.catch(() => undefined);
      return Promise.resolve(buildFallback());
    }

    return new Promise<T>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.expiredHit = true;
          resolve(buildFallback());
        }
      }, rem);
      timer.unref();

      promise.then(
        (val) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(val);
          }
        },
        () => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(buildFallback());
          }
        },
      );
    });
  }
}

export function createMemoryDeadline(
  budgetMs: number = LIMITS.MEMORY_V2.PREFETCH_TIMEOUT_MS,
): MemoryDeadline {
  return new MemoryDeadline(budgetMs);
}
