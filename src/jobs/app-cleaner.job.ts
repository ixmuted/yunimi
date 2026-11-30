import { LIMITS } from '../config/limits.config.js';
import { logger } from '../shared/logger.js';

export interface AppCleanerDeps {
  sweepStuckQueues: (maxAgeMs: number) => number;
  sweepRateLimiter: (idleMs: number, maxEntries: number) => number;
  sweepSettingsCache: () => number;
  sweepQuotaCache: () => number;
  sweepFilesUriCache: () => number;
  sweepHotIdempotency: () => number;
  sweepMediaRouter: () => number;
  sweepStaleTyping: (maxAgeMs: number) => number;
  sweepToolRateLimits?: () => number;
  sweepLastBotMessages?: () => number;
  pruneKeyPoolBuckets?: () => number;
  sweepEmbeddingCache?: () => number;
  sweepSettingsUi?: () => number;
  sweepBoundInteractions?: () => number;
  intervalMs?: number;
}

export interface AppCleanerSummary {
  evictedQueues: number;
  evictedRateLimits: number;
  prunedSettings: number;
  prunedQuota: number;
  prunedFilesUri: number;
  prunedIdempotency: number;
  prunedMedia: number;
  stoppedTyping: number;
  prunedToolRateLimits: number;
  prunedLastBotMessages: number;
  prunedKeyPoolBuckets: number;
  prunedEmbeddingCache: number;
  prunedSettingsUi: number;
  prunedBoundInteractions: number;
}

export class AppCleanerJob {
  private readonly log = logger.child({ module: 'app-cleaner-job' });
  private readonly intervalMs: number;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly deps: AppCleanerDeps) {
    this.intervalMs = deps.intervalMs ?? LIMITS.MEMORY_MB.CLEANER_INTERVAL_MS;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.runOnce();
    }, this.intervalMs);
    this.timer.unref();
    this.log.info({ intervalMs: this.intervalMs }, 'AppCleanerJob started');
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      this.log.info('AppCleanerJob stopped');
    }
  }

  runOnce(): AppCleanerSummary {
    const summary: AppCleanerSummary = {
      evictedQueues: this.deps.sweepStuckQueues(LIMITS.QUEUE.STUCK_TIMEOUT_MS),
      evictedRateLimits: this.deps.sweepRateLimiter(
        LIMITS.RATE_LIMIT.IDLE_BUCKET_TTL_MS,
        LIMITS.RATE_LIMIT.MAX_BUCKETS,
      ),
      prunedSettings: this.deps.sweepSettingsCache(),
      prunedQuota: this.deps.sweepQuotaCache(),
      prunedFilesUri: this.deps.sweepFilesUriCache(),
      prunedIdempotency: this.deps.sweepHotIdempotency(),
      prunedMedia: this.deps.sweepMediaRouter(),
      stoppedTyping: this.deps.sweepStaleTyping(LIMITS.STREAMING.TYPING_MAX_MS),
      prunedToolRateLimits: this.deps.sweepToolRateLimits?.() ?? 0,
      prunedLastBotMessages: this.deps.sweepLastBotMessages?.() ?? 0,
      prunedKeyPoolBuckets: this.deps.pruneKeyPoolBuckets?.() ?? 0,
      prunedEmbeddingCache: this.deps.sweepEmbeddingCache?.() ?? 0,
      prunedSettingsUi: this.deps.sweepSettingsUi?.() ?? 0,
      prunedBoundInteractions: this.deps.sweepBoundInteractions?.() ?? 0,
    };

    if (summary.evictedQueues > 0 || summary.stoppedTyping > 0) {
      this.log.warn(summary, 'AppCleanerJob evicted stuck queues or stale typing timers');
    }

    return summary;
  }
}
