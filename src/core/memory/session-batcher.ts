import { LIMITS } from '../../config/limits.config.js';
import { logger } from '../../shared/logger.js';
import type {
  IMemoryExtractorPort,
  IMemoryRepository,
  MemoryContext,
  MemoryQueueItem,
} from '../ports/memory.port.js';
import type { MemoryConsolidator } from './consolidator.js';
import type { GuildMemoryService } from './guild-memory.service.js';
import type { MemoryIngestQueue } from './ingest-queue.js';
import type { MemoryCacheRegistry } from './memory.caches.js';
import type { ProfileCardService } from './profile-card.service.js';
import type { MemoryReconciler } from './reconciler.js';

interface SessionBucket {
  items: MemoryQueueItem[];
  lastTouchedAt: number;
}

export class MemorySessionBatcher {
  private readonly buckets = new Map<string, SessionBucket>();
  private timer: NodeJS.Timeout | null = null;
  private processing = false;

  constructor(
    private readonly ingestQueue: MemoryIngestQueue,
    private readonly memoryRepo: IMemoryRepository,
    private readonly extractor: IMemoryExtractorPort,
    private readonly reconciler: MemoryReconciler,
    private readonly consolidator: MemoryConsolidator,
    private readonly profileCards: ProfileCardService,
    private readonly guildMemory: GuildMemoryService,
    private readonly caches: MemoryCacheRegistry,
  ) {}

  enqueueTurn(item: MemoryQueueItem): void {
    if (!this.ingestQueue.enqueue(item)) return;

    const key = `${item.userId}:${item.channelId}`;
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { items: [], lastTouchedAt: Date.now() };
      this.buckets.set(key, bucket);
    }
    bucket.items.push(item);
    bucket.lastTouchedAt = Date.now();

    if (bucket.items.length >= LIMITS.MEMORY_V2.SESSION_BATCH_MIN_TURNS) {
      void this.flushBucket(key);
    }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.flushIdleBuckets();
    }, 30_000);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.ingestQueue.flushToMongo();
    await this.flushAllBuckets();
  }

  async flushIdleBuckets(): Promise<void> {
    if (this.ingestQueue.isPaused() || this.processing) return;
    const now = Date.now();
    for (const [key, bucket] of Array.from(this.buckets.entries())) {
      if (now - bucket.lastTouchedAt >= LIMITS.MEMORY_V2.SESSION_BATCH_IDLE_MS) {
        await this.flushBucket(key);
      }
    }
  }

  async flushAllBuckets(): Promise<void> {
    for (const key of Array.from(this.buckets.keys())) {
      await this.flushBucket(key);
    }
  }

  private async flushBucket(key: string): Promise<void> {
    const bucket = this.buckets.get(key);
    if (!bucket || bucket.items.length === 0) {
      this.buckets.delete(key);
      return;
    }
    this.buckets.delete(key);
    this.processing = true;

    try {
      const turns = bucket.items;
      const first = turns[0]!;
      const extractUserMemory = turns.some((t) => t.userMemoryEnabled);
      const extractGuildSocial = Boolean(first.guildId) && turns.some((t) => t.serverMemoryEnabled);

      if (!extractUserMemory && !extractGuildSocial) return;

      const existingProfile = extractUserMemory
        ? await this.memoryRepo.getProfile(first.userId)
        : null;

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
        if (extracted.userFacts.length > 0) {
          await this.reconciler.reconcile(first.userId, extracted.userFacts, {
            origin: 'auto_extract',
            channelId: first.channelId,
            guildId: first.guildId,
            messageId: first.messageId,
            excerpt: first.authorText.slice(0, 120),
          });
          this.caches.hotIndex.delete(first.userId);
        }

        await this.profileCards.rebuildUserProfile(
          first.userId,
          extracted.relationshipDelta,
          turns.length,
        );
        await this.consolidator.consolidateIfNeeded(first.userId);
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

      await this.memoryRepo
        .ackQueueBatch(turns.map((t) => t._id))
        .catch(() => undefined);
    } catch (err) {
      logger.warn({ err, key }, 'Background memory session batch flush failed');
    } finally {
      this.processing = false;
    }
  }
}
