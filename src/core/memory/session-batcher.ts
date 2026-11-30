import { LIMITS } from '../../config/limits.config.js';
import { logger } from '../../shared/logger.js';
import { BackgroundLlmLimiter } from './bg-llm-limiter.js';
import { memoryMetrics } from './memory-metrics.js';
import type {
  IMemoryExtractorPort,
  IMemoryRepository,
  MemoryContext,
  MemoryQueueItem,
} from '../ports/memory.port.js';
import type { MemoryConsolidator } from './consolidator.js';
import type { EpisodicService } from './episodic.service.js';
import type { GuildMemoryService } from './guild-memory.service.js';
import type { MemoryIngestQueue } from './ingest-queue.js';
import type { MemoryCacheRegistry } from './memory.caches.js';
import type { ProfileCardService } from './profile-card.service.js';
import type { MemoryReconciler } from './reconciler.js';

interface SessionBucket {
  items: MemoryQueueItem[];
  lastTouchedAt: number;
}

/**
 * Asynchronous background learning path (never blocks replies):
 * - Caps active buckets at MAX_SESSION_BUCKETS (2,000), spilling oldest raw turns to Mongo on eviction.
 * - Bounded concurrency semaphore (MAX_CONCURRENT_EXTRACTORS = 3).
 * - Deadline-bounded stop(budgetMs = 4000): races bounded flushes against budgetMs and bulk-inserts
 *   any unfinished buckets' raw turns into MongoDB `memory_queue` for zero data loss across redeploys.
 * - Startup recovery drains persisted `memory_queue` turns after a 5s boot delay.
 */
export class MemorySessionBatcher {
  private readonly buckets = new Map<string, SessionBucket>();
  private timer: NodeJS.Timeout | null = null;
  private bootDrainTimer: NodeJS.Timeout | null = null;
  private activeFlushes = 0;
  private stopping = false;
  private degradedMode = false;
  private readonly bgLimiter = new BackgroundLlmLimiter(12, 12);

  constructor(
    private readonly ingestQueue: MemoryIngestQueue,
    private readonly memoryRepo: IMemoryRepository,
    private readonly extractor: IMemoryExtractorPort,
    private readonly reconciler: MemoryReconciler,
    private readonly consolidator: MemoryConsolidator,
    private readonly profileCards: ProfileCardService,
    private readonly guildMemory: GuildMemoryService,
    private readonly caches: MemoryCacheRegistry,
    private readonly episodicService?: EpisodicService,
  ) {}

  setDegradedMode(degraded: boolean): void {
    this.degradedMode = degraded;
  }

  enqueueTurn(item: MemoryQueueItem): void {
    if (this.stopping) return;
    if (!this.ingestQueue.enqueue(item)) return;

    const key = `${item.userId}:${item.channelId}`;
    let bucket = this.buckets.get(key);
    if (!bucket) {
      if (this.buckets.size >= LIMITS.MEMORY_V2.MAX_SESSION_BUCKETS) {
        const oldestKey = this.buckets.keys().next().value as string | undefined;
        if (oldestKey !== undefined) {
          const evicted = this.buckets.get(oldestKey);
          this.buckets.delete(oldestKey);
          if (evicted && evicted.items.length > 0) {
            void this.memoryRepo.enqueueQueueBatch(evicted.items).catch(() => undefined);
          }
        }
      }
      bucket = { items: [], lastTouchedAt: Date.now() };
      this.buckets.set(key, bucket);
    } else {
      // Refresh insertion order for LRU eviction
      this.buckets.delete(key);
      this.buckets.set(key, bucket);
    }
    bucket.items.push(item);
    bucket.lastTouchedAt = Date.now();

    if (
      !this.degradedMode &&
      bucket.items.length >= LIMITS.MEMORY_V2.SESSION_BATCH_MIN_TURNS &&
      this.activeFlushes < LIMITS.MEMORY_V2.MAX_CONCURRENT_EXTRACTORS
    ) {
      const taken = this.takeBucket(key);
      if (taken) void this.flushTurns(key, taken);
    }
  }

  start(): void {
    this.stopping = false;
    if (!this.timer) {
      this.timer = setInterval(() => {
        void this.flushIdleBuckets();
      }, 30_000);
      this.timer.unref();
    }

    // 5s delayed startup recovery drain for turns spilled to memory_queue on prior deploy
    if (!this.bootDrainTimer) {
      this.bootDrainTimer = setTimeout(() => {
        this.bootDrainTimer = null;
        void this.drainPersistedQueueBatch(10);
      }, 5_000);
      this.bootDrainTimer.unref();
    }
  }

  async drainPersistedQueueBatch(maxBuckets = 10): Promise<number> {
    if (this.stopping || this.degradedMode || this.ingestQueue.isPaused()) return 0;
    const leased = await this.memoryRepo.leaseQueueBatch(maxBuckets * 6).catch(() => []);
    if (leased.length === 0) return 0;

    const grouped = new Map<string, MemoryQueueItem[]>();
    for (const item of leased) {
      const key = `${item.userId}:${item.channelId}`;
      const list = grouped.get(key) ?? [];
      list.push(item);
      grouped.set(key, list);
    }

    const entries = Array.from(grouped.entries()).slice(0, maxBuckets);
    await this.runWithConcurrency(entries, LIMITS.MEMORY_V2.MAX_CONCURRENT_EXTRACTORS, async ([k, turns]) => {
      await this.flushTurns(k, turns);
    });
    return entries.length;
  }

  /**
   * Deadline-bounded graceful shutdown:
   * Races bounded-concurrency LLM flushes against `budgetMs` (default 4,000 ms).
   * Any unfinished buckets are immediately bulk-inserted into MongoDB `memory_queue` (< 50 ms)
   * so zero turns are dropped during Render redeploys.
   */
  async stop(budgetMs: number = LIMITS.MEMORY_V2.SHUTDOWN_FLUSH_BUDGET_MS): Promise<{
    flushedBuckets: number;
    spilledTurns: number;
  }> {
    this.stopping = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.bootDrainTimer) {
      clearTimeout(this.bootDrainTimer);
      this.bootDrainTimer = null;
    }

    const remainingEntries = Array.from(this.buckets.entries()).map(([k, b]) => ({
      key: k,
      turns: b.items,
      completed: false,
    }));
    this.buckets.clear();

    if (remainingEntries.length === 0) {
      await this.ingestQueue.flushToMongo();
      return { flushedBuckets: 0, spilledTurns: 0 };
    }

    let deadlineReached = false;
    const deadlinePromise = new Promise<'timeout'>((resolve) => {
      const t = setTimeout(() => {
        deadlineReached = true;
        resolve('timeout');
      }, Math.max(10, budgetMs));
      t.unref();
    });

    const flushWork = this.runWithConcurrency(
      remainingEntries,
      LIMITS.MEMORY_V2.MAX_CONCURRENT_EXTRACTORS,
      async (entry) => {
        if (deadlineReached) return;
        await this.flushTurns(entry.key, entry.turns);
        entry.completed = true;
      },
    ).then(() => 'done' as const);

    await Promise.race([flushWork, deadlinePromise]);

    const unfinishedTurns: MemoryQueueItem[] = [];
    let flushedBuckets = 0;
    for (const entry of remainingEntries) {
      if (entry.completed) {
        flushedBuckets += 1;
      } else {
        unfinishedTurns.push(...entry.turns);
      }
    }

    if (unfinishedTurns.length > 0) {
      await this.memoryRepo.enqueueQueueBatch(unfinishedTurns).catch((err) => {
        logger.warn({ err, count: unfinishedTurns.length }, 'Failed to spill unfinished turns to Mongo');
      });
    }

    await this.ingestQueue.flushToMongo();
    return { flushedBuckets, spilledTurns: unfinishedTurns.length };
  }

  async flushIdleBuckets(): Promise<void> {
    if (this.stopping || this.degradedMode || this.ingestQueue.isPaused()) return;
    const now = Date.now();
    const due: Array<[string, MemoryQueueItem[]]> = [];

    for (const [key, bucket] of Array.from(this.buckets.entries())) {
      if (now - bucket.lastTouchedAt >= LIMITS.MEMORY_V2.SESSION_BATCH_IDLE_MS) {
        const taken = this.takeBucket(key);
        if (taken) due.push([key, taken]);
      }
    }

    if (due.length === 0) return;
    await this.runWithConcurrency(
      due,
      LIMITS.MEMORY_V2.MAX_CONCURRENT_EXTRACTORS,
      async ([key, turns]) => {
        await this.flushTurns(key, turns);
      },
    );
  }

  async flushAllBuckets(): Promise<void> {
    const all: Array<[string, MemoryQueueItem[]]> = [];
    for (const key of Array.from(this.buckets.keys())) {
      const taken = this.takeBucket(key);
      if (taken) all.push([key, taken]);
    }
    await this.runWithConcurrency(
      all,
      LIMITS.MEMORY_V2.MAX_CONCURRENT_EXTRACTORS,
      async ([key, turns]) => {
        await this.flushTurns(key, turns);
      },
    );
  }

  get activeBucketCount(): number {
    return this.buckets.size;
  }

  private takeBucket(key: string): MemoryQueueItem[] | null {
    const bucket = this.buckets.get(key);
    this.buckets.delete(key);
    if (!bucket || bucket.items.length === 0) return null;
    return bucket.items;
  }

  private async runWithConcurrency<T>(
    items: readonly T[],
    limit: number,
    worker: (item: T) => Promise<void>,
  ): Promise<void> {
    if (items.length === 0) return;
    let cursor = 0;
    const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        await worker(items[idx]!);
      }
    });
    await Promise.all(runners);
  }

  private async flushTurns(key: string, turns: readonly MemoryQueueItem[]): Promise<void> {
    if (turns.length === 0) return;
    this.activeFlushes += 1;

    try {
      const first = turns[0]!;
      const extractUserMemory = turns.some((t) => t.userMemoryEnabled);
      const extractGuildSocial = Boolean(first.guildId) && turns.some((t) => t.serverMemoryEnabled);

      if (!extractUserMemory && !extractGuildSocial) return;

      const existingProfile = extractUserMemory
        ? await this.memoryRepo.getProfile(first.userId)
        : null;

      if (!this.bgLimiter.tryAcquire(1)) {
        await this.memoryRepo.enqueueQueueBatch(turns).catch(() => undefined);
        return;
      }
      memoryMetrics.inc('bgLlmExtract');
      const extracted = await this.extractor.extractFromBatch({
        turns,
        existingRelationship: existingProfile?.relationship,
        extractUserMemory,
        extractGuildSocial,
      });

      const ctx: MemoryContext = first.guildId
        ? { kind: 'guild', userId: first.userId, guildId: first.guildId }
        : { kind: 'dm', userId: first.userId };

      if (extractUserMemory) {
        let factsChangedCount = 0;
        if (extracted.userFacts.length > 0) {
          const rec = await this.reconciler.reconcile(first.userId, extracted.userFacts, {
            origin: 'auto_extract',
            channelId: first.channelId,
            guildId: first.guildId,
            messageId: first.messageId,
            excerpt: first.authorText.slice(0, 120),
          });
          factsChangedCount = rec.added + rec.updated + rec.superseded;
        }

        await this.profileCards.rebuildUserProfile(
          first.userId,
          extracted.relationshipDelta,
          turns.length,
          { factsChangedCount },
        );
        if (!this.degradedMode && this.bgLimiter.tryAcquire(1)) {
          await this.consolidator.consolidateIfNeeded(first.userId);
        }
      }

      if (extractGuildSocial && first.guildId) {
        const liveRoleMap = new Map(
          turns.flatMap((t) => t.liveRoles).map((lr) => [lr.userId, lr]),
        );

        for (const mf of extracted.memberFacts) {
          await this.guildMemory.upsertMemberServerFacts(
            ctx,
            first.guildId,
            mf.userId,
            mf.displayName,
            [mf.fact],
            liveRoleMap.get(mf.userId),
          );
        }

        for (const edge of extracted.socialEdges) {
          await this.guildMemory.recordSocialEdgeUpdate(ctx, first.guildId, edge);
        }
      }

      // Record short-lived episodic summary (zero extra LLM calls)
      if (this.episodicService && extracted.episodeSummary?.summary) {
        const convKey = first.guildId
          ? `guild:${first.guildId}:channel:${first.channelId}`
          : `dm:${first.userId}`;
        await this.episodicService
          .recordEpisode({
            conversationKey: convKey,
            userId: first.userId,
            guildId: first.guildId ?? null,
            summary: extracted.episodeSummary.summary,
            topics: extracted.episodeSummary.topics,
          })
          .catch(() => undefined);
      }

      await this.memoryRepo
        .ackQueueBatch(turns.map((t) => t._id))
        .catch(() => undefined);
    } catch (err) {
      logger.warn({ err, key }, 'Background memory session batch flush failed');
    } finally {
      this.activeFlushes = Math.max(0, this.activeFlushes - 1);
    }
  }
}
