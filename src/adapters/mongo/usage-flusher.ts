import { LIMITS } from '../../config/limits.config.js';
import type {
  IQuotaRepository,
  IUsageFlusher,
  UsageDelta,
} from '../../core/ports/storage.port.js';
import { logger } from '../../shared/logger.js';

export class MongoUsageFlusher implements IUsageFlusher {
  private readonly pending = new Map<string, UsageDelta>();
  private timer: NodeJS.Timeout | null = null;
  private flushing = false;

  constructor(
    private readonly quotaRepo: IQuotaRepository,
    private readonly intervalMs: number = LIMITS.QUOTA.FLUSH_INTERVAL_MS,
  ) {}

  enqueue(delta: UsageDelta): void {
    const key = `${delta.date}:${delta.scopeType}:${delta.scopeId}`;
    const existing = this.pending.get(key);
    if (!existing) {
      this.pending.set(key, { ...delta });
      return;
    }

    existing.msgCount = (existing.msgCount ?? 0) + (delta.msgCount ?? 0);
    existing.inputTokens = (existing.inputTokens ?? 0) + (delta.inputTokens ?? 0);
    existing.cachedTokens = (existing.cachedTokens ?? 0) + (delta.cachedTokens ?? 0);
    existing.thoughtTokens = (existing.thoughtTokens ?? 0) + (delta.thoughtTokens ?? 0);
    existing.outputTokens = (existing.outputTokens ?? 0) + (delta.outputTokens ?? 0);
    existing.decisionTokens = (existing.decisionTokens ?? 0) + (delta.decisionTokens ?? 0);
    existing.estimatedCostUsd =
      (existing.estimatedCostUsd ?? 0) + (delta.estimatedCostUsd ?? 0);
  }

  async flush(): Promise<void> {
    if (this.flushing || this.pending.size === 0) return;
    this.flushing = true;

    const batch = Array.from(this.pending.values());
    this.pending.clear();

    try {
      await this.quotaRepo.bulkIncrementUsage(batch);
    } catch (err) {
      logger.warn({ err, batchSize: batch.length }, 'Failed to flush usage deltas; re-queueing');
      for (const delta of batch) {
        this.enqueue(delta);
      }
    } finally {
      this.flushing = false;
    }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.flush();
    }, this.intervalMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.flush();
  }
}
