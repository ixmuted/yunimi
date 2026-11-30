import type { GeminiEmbeddingAdapter } from '../adapters/gemini/embedding.adapter.js';
import type { GeminiMemoryExtractorAdapter } from '../adapters/gemini/memory-extractor.adapter.js';
import { MemoryConsolidator } from '../core/memory/consolidator.js';
import { EpisodicService } from '../core/memory/episodic.service.js';
import { GuildMemoryService } from '../core/memory/guild-memory.service.js';
import { MemoryIngestQueue } from '../core/memory/ingest-queue.js';
import { MemoryCacheRegistry } from '../core/memory/memory.caches.js';
import { MemoryService } from '../core/memory/memory.service.js';
import { ProfileCardService } from '../core/memory/profile-card.service.js';
import { MemoryReconciler } from '../core/memory/reconciler.js';
import { MemorySessionBatcher } from '../core/memory/session-batcher.js';
import type { AppRepositories } from './repositories.factory.js';

export interface MemorySystemServices {
  readonly memoryCaches: MemoryCacheRegistry;
  readonly ingestQueue: MemoryIngestQueue;
  readonly episodicService: EpisodicService;
  readonly memoryService: MemoryService;
  readonly guildMemoryService: GuildMemoryService;
  readonly sessionBatcher: MemorySessionBatcher;
}

/** Wires the complete Memory v2.2 subsystem (caches, reconciler, consolidator, cards, batcher). */
export function createMemorySystem(
  repos: Pick<
    AppRepositories,
    'memoryRepo' | 'guildMemoryRepo' | 'socialGraphRepo' | 'episodicRepo'
  >,
  embeddingAdapter: GeminiEmbeddingAdapter,
  memoryExtractorAdapter: GeminiMemoryExtractorAdapter,
): MemorySystemServices {
  const memoryCaches = new MemoryCacheRegistry();
  const ingestQueue = new MemoryIngestQueue(repos.memoryRepo);
  const reconciler = new MemoryReconciler(
    repos.memoryRepo,
    embeddingAdapter,
    memoryExtractorAdapter,
    memoryCaches,
  );
  const episodicService = new EpisodicService(repos.episodicRepo, memoryCaches);
  const consolidator = new MemoryConsolidator(
    repos.memoryRepo,
    embeddingAdapter,
    memoryExtractorAdapter,
  );
  const profileCards = new ProfileCardService(
    repos.memoryRepo,
    repos.guildMemoryRepo,
    memoryExtractorAdapter,
    memoryCaches,
  );
  const memoryService = new MemoryService(
    repos.memoryRepo,
    embeddingAdapter,
    memoryCaches,
    reconciler,
  );
  const guildMemoryService = new GuildMemoryService(
    repos.guildMemoryRepo,
    repos.socialGraphRepo,
    repos.memoryRepo,
    memoryCaches,
    profileCards,
  );
  const sessionBatcher = new MemorySessionBatcher(
    ingestQueue,
    repos.memoryRepo,
    memoryExtractorAdapter,
    reconciler,
    consolidator,
    profileCards,
    guildMemoryService,
    memoryCaches,
    episodicService,
  );

  return {
    memoryCaches,
    ingestQueue,
    episodicService,
    memoryService,
    guildMemoryService,
    sessionBatcher,
  };
}
