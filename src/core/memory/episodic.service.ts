import { randomUUID } from 'node:crypto';
import { LIMITS } from '../../config/limits.config.js';
import type {
  EpisodicSummaryDoc,
  IEpisodicRepository,
} from '../ports/memory.port.js';
import type { MemoryDeadline } from './deadline.js';
import type { MemoryCacheRegistry } from './memory.caches.js';
import { memoryMetrics } from './memory-metrics.js';
import { checkNeverStore } from './scope.policy.js';

export interface RecordEpisodeInput {
  readonly conversationKey: string;
  readonly userId: string;
  readonly guildId: string | null;
  readonly summary: string;
  readonly topics?: readonly string[];
  readonly now?: Date;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Short-lived Episodic Summaries (10-day TTL):
 * Bridges the 10-message rolling window and permanent memory_facts with zero extra LLM calls.
 */
export class EpisodicService {
  private readonly inflight = new Map<string, Promise<readonly EpisodicSummaryDoc[]>>();

  constructor(
    private readonly repo: IEpisodicRepository,
    private readonly caches: MemoryCacheRegistry,
  ) {}

  warmUp(conversationKey: string): void {
    if (
      !this.caches.episodicSummary.has(conversationKey) &&
      !this.caches.isNegativeMiss(`ep:${conversationKey}`)
    ) {
      void this.prefetchRecent(conversationKey).catch(() => undefined);
    }
  }

  async recordEpisode(input: RecordEpisodeInput): Promise<EpisodicSummaryDoc | null> {
    const trimmed = input.summary.trim().slice(0, LIMITS.MEMORY_V2.EPISODIC_MAX_CHARS);
    if (!trimmed) return null;

    // Never allow sensitive data into episodic recaps
    const safety = checkNeverStore(trimmed);
    if (safety.blocked) return null;

    const now = input.now ?? new Date();
    const expiresAt = new Date(now.getTime() + LIMITS.MEMORY_V2.EPISODIC_TTL_DAYS * MS_PER_DAY);
    const topics = (input.topics ?? [])
      .map((t) => t.trim().slice(0, 32))
      .filter((t) => t.length > 0 && !checkNeverStore(t).blocked)
      .slice(0, 5);

    const doc: EpisodicSummaryDoc = {
      _id: randomUUID(),
      conversationKey: input.conversationKey,
      userId: input.userId,
      guildId: input.guildId,
      summary: trimmed,
      topics,
      createdAt: now,
      expiresAt,
    };

    await this.repo.insertEpisode(doc);

    const prev = this.caches.episodicSummary.get(input.conversationKey) ?? [];
    const next = [doc, ...prev.filter((d) => d.expiresAt.getTime() > now.getTime())].slice(
      0,
      LIMITS.MEMORY_V2.EPISODIC_MAX_PER_CONTEXT,
    );
    this.caches.clearNegativeMiss(`ep:${input.conversationKey}`);
    this.caches.episodicSummary.set(input.conversationKey, next);
    return doc;
  }

  async prefetchRecent(
    conversationKey: string,
    now: Date = new Date(),
    deadline?: MemoryDeadline,
  ): Promise<readonly EpisodicSummaryDoc[]> {
    const t0 = performance.now();
    const cached = this.caches.episodicSummary.get(conversationKey);
    if (cached) {
      const valid = cached.filter((d) => d.expiresAt.getTime() > now.getTime());
      if (valid.length > 0) {
        memoryMetrics.recordStage('episodic', performance.now() - t0);
        return valid;
      }
    }
    if (this.caches.isNegativeMiss(`ep:${conversationKey}`)) {
      memoryMetrics.recordStage('episodic', performance.now() - t0);
      return [];
    }

    let p = this.inflight.get(conversationKey);
    if (!p) {
      p = this.repo
        .findRecentByConversation(conversationKey, LIMITS.MEMORY_V2.EPISODIC_MAX_PER_CONTEXT, now)
        .then((loaded) => {
          if (loaded.length > 0) {
            this.caches.clearNegativeMiss(`ep:${conversationKey}`);
            this.caches.episodicSummary.set(conversationKey, loaded);
          } else {
            this.caches.markNegativeMiss(`ep:${conversationKey}`);
          }
          return loaded;
        })
        .catch(() => [] as EpisodicSummaryDoc[])
        .finally(() => {
          this.inflight.delete(conversationKey);
        });
      this.inflight.set(conversationKey, p);
    }

    const result = deadline
      ? await deadline.race(p, () => {
          memoryMetrics.inc('deadlineHit');
          return [] as EpisodicSummaryDoc[];
        })
      : await p;
    memoryMetrics.recordStage('episodic', performance.now() - t0);
    return result;
  }
}
