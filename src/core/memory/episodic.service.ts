import { randomUUID } from 'node:crypto';
import { LIMITS } from '../../config/limits.config.js';
import type {
  EpisodicSummaryDoc,
  IEpisodicRepository,
} from '../ports/memory.port.js';
import type { MemoryCacheRegistry } from './memory.caches.js';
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
  constructor(
    private readonly repo: IEpisodicRepository,
    private readonly caches: MemoryCacheRegistry,
  ) {}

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
    this.caches.episodicSummary.set(input.conversationKey, next);
    return doc;
  }

  async prefetchRecent(
    conversationKey: string,
    now: Date = new Date(),
  ): Promise<readonly EpisodicSummaryDoc[]> {
    const cached = this.caches.episodicSummary.get(conversationKey);
    if (cached) {
      const valid = cached.filter((d) => d.expiresAt.getTime() > now.getTime());
      if (valid.length > 0) return valid;
    }

    const loaded = await this.repo
      .findRecentByConversation(conversationKey, LIMITS.MEMORY_V2.EPISODIC_MAX_PER_CONTEXT, now)
      .catch(() => [] as EpisodicSummaryDoc[]);

    if (loaded.length > 0) {
      this.caches.episodicSummary.set(conversationKey, loaded);
    }
    return loaded;
  }
}
