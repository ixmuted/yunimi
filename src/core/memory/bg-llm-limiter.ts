import { memoryMetrics } from './memory-metrics.js';

/**
 * Lightweight token-bucket limiter for background memory LLM work
 * (extraction, gray-zone reconcile, profile card rebuild, consolidation).
 * Keeps background LLM work strictly below chat priority on Render Free / Gemini rate limits.
 */
export class BackgroundLlmLimiter {
  private tokens: number;
  private lastRefillAt: number;

  constructor(
    private readonly capacity = 12,
    private readonly refillPerMin = 12,
  ) {
    this.tokens = capacity;
    this.lastRefillAt = Date.now();
  }

  private refill(now = Date.now()): void {
    const elapsedMin = Math.max(0, (now - this.lastRefillAt) / 60_000);
    if (elapsedMin > 0) {
      this.tokens = Math.min(this.capacity, this.tokens + elapsedMin * this.refillPerMin);
      this.lastRefillAt = now;
    }
  }

  tryAcquire(cost = 1, now = Date.now()): boolean {
    this.refill(now);
    if (this.tokens < cost) {
      memoryMetrics.inc('bgLlmSkippedBudget');
      return false;
    }
    this.tokens -= cost;
    return true;
  }

  available(now = Date.now()): number {
    this.refill(now);
    return Math.floor(this.tokens);
  }
}
