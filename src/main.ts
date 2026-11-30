import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DiscordActionsAdapter } from './adapters/discord/discord-actions.adapter.js';
import { GeminiDecisionsAdapter } from './adapters/gemini/decisions.adapter.js';
import { GeminiEmbeddingAdapter } from './adapters/gemini/embedding.adapter.js';
import { MongoKnowledgeSearchAdapter } from './adapters/mongo/repositories/knowledge.repo.js';
import { GeminiFilesAdapter } from './adapters/gemini/files.adapter.js';
import { getGeminiKeyPool } from './adapters/gemini/gemini.client.js';
import { GeminiInteractionsAdapter } from './adapters/gemini/interactions.adapter.js';
import { GeminiMemoryExtractorAdapter } from './adapters/gemini/memory-extractor.adapter.js';
import { MediaSearchAdapter } from './adapters/http/media-search.adapter.js';
import { ensureMongoIndexes } from './adapters/mongo/index-manager.js';
import { MongoConnection } from './adapters/mongo/mongo.connection.js';
import { MongoConversationRepository } from './adapters/mongo/repositories/conversation.repo.js';
import { MongoEpisodicRepository } from './adapters/mongo/repositories/episodic.repo.js';
import { MongoGuildMemoryRepository } from './adapters/mongo/repositories/guild-memory.repo.js';
import { MongoGuildRepository } from './adapters/mongo/repositories/guild.repo.js';
import { MongoIdempotencyRepository } from './adapters/mongo/repositories/idempotency.repo.js';
import { MongoJobRepository } from './adapters/mongo/repositories/job.repo.js';
import { MongoMemoryRepository } from './adapters/mongo/repositories/memory.repo.js';
import { MongoQuotaRepository } from './adapters/mongo/repositories/quota.repo.js';
import { MongoReminderRepository } from './adapters/mongo/repositories/reminder.repo.js';
import { MongoSocialGraphRepository } from './adapters/mongo/repositories/social-graph.repo.js';
import { MongoUserRepository } from './adapters/mongo/repositories/user.repo.js';
import { MongoUsageFlusher } from './adapters/mongo/usage-flusher.js';
import { loadEnv, parseOwnerGuildIds } from './config/env.schema.js';
import { MODELS, type ChatModelId } from './config/models.config.js';
import { ToolLoopOrchestrator } from './core/agent/tool-loop.orchestrator.js';
import { DiscordInfoCapabilityPack } from './core/agent/tools/packs/discord-info.pack.js';
import { DiscordMsgCapabilityPack } from './core/agent/tools/packs/discord-msg.pack.js';
import { MediaFindCapabilityPack } from './core/agent/tools/packs/media-find.pack.js';
import { MemoryCapabilityPack } from './core/agent/tools/packs/memory.pack.js';
import { SummaryCapabilityPack } from './core/agent/tools/packs/summary.pack.js';
import { TimeScheduleCapabilityPack } from './core/agent/tools/packs/time-schedule.pack.js';
import { WebSearchCapabilityPack } from './core/agent/tools/packs/web-search.pack.js';
import { ToolRegistry } from './core/agent/tools/tool-registry.js';
import { MediaRouterService } from './core/conversation/media-router.service.js';
import { PromptAssembler } from './core/conversation/prompt-assembler.js';
import { MemoryConsolidator } from './core/memory/consolidator.js';
import { EpisodicService } from './core/memory/episodic.service.js';
import { GuildMemoryService } from './core/memory/guild-memory.service.js';
import { MemoryIngestQueue } from './core/memory/ingest-queue.js';
import { MemoryCacheRegistry } from './core/memory/memory.caches.js';
import { memoryMetrics } from './core/memory/memory-metrics.js';
import { MemoryService } from './core/memory/memory.service.js';
import { PostReplyQueue } from './core/memory/post-reply-queue.js';
import { ProfileCardService } from './core/memory/profile-card.service.js';
import { MemoryReconciler } from './core/memory/reconciler.js';
import { MemorySessionBatcher } from './core/memory/session-batcher.js';
import { MessageOrchestrator } from './core/pipeline/message-orchestrator.js';
import { TriageService } from './core/pipeline/triage.service.js';
import { UserQueueService } from './core/pipeline/user-queue.service.js';
import { BudgetGuardService } from './core/quota/budget-guard.service.js';
import { DailyQuotaService } from './core/quota/daily-quota.service.js';
import { RateLimiterService } from './core/quota/rate-limiter.service.js';
import { EffectiveSettingsService } from './core/settings/effective-settings.service.js';
import { SummaryService } from './core/summary/summary.service.js';
import { createHttpServer } from './http/server.js';
import { AppCleanerJob } from './jobs/app-cleaner.job.js';
import { MemoryWatchdogJob } from './jobs/memory-watchdog.job.js';
import { ReminderPollerJob } from './jobs/reminder-poller.job.js';
import { logger } from './shared/logger.js';
import { createDiscordClient } from './transport/discord/client.factory.js';
import { registerInteractionCreateEvent } from './transport/discord/events/interactionCreate.event.js';
import { registerMessageCreateEvent } from './transport/discord/events/messageCreate.event.js';
import { registerGuildCreateEvent } from './transport/discord/events/guildCreate.event.js';
import {
  clearSettingsUiTimers,
  sweepSettingsUiCaches,
} from './transport/discord/components/settings-v2.ui.js';
import { registerReadyEvent } from './transport/discord/events/ready.event.js';
import { GuildCapabilityGate } from './transport/discord/ingestion/guild-capability.gate.js';
import { DiscordMessageNormalizer } from './transport/discord/ingestion/message-normalizer.js';
import { DiscordStreamPresenter } from './transport/discord/presenters/stream-presenter.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const NORMAL_SERVER_TOOLS_SECTION = [
  'CAPABILITY TOOLS (ON-DEMAND — NEVER ANNOUNCE OR EXPOSE TOOL NAMES):',
  '- Only use tools actually attached on the current turn. If memory is disabled and not provided, do not claim you saved or searched it.',
  '- `memory` (`search`, `save`, `forget`, `social` — only present when user/server memory is enabled): Save durable personal facts for the current user, forget on request, search past memories when referenced, or check public server social context. Respect the Manipulation Safeguards above.',
  '- `time_schedule` (`now`, `set_tz`, `msg_time`, `elapsed`, `remind`, `list_reminders`, `cancel_reminder`, `birthday`): ALWAYS call `now` when asked for the current time/date (never guess). Save timezone with `set_tz`, manage reminders with `remind`/`list_reminders`/`cancel_reminder` (ask timezone first if unknown), save birthdays silently with `birthday`, and check timestamps/elapsed time with `msg_time`/`elapsed`.',
].join('\n');

async function loadSystemPrompts(): Promise<{
  ownerSystemPrompt: string;
  normalSystemPrompt: string;
}> {
  const v2Path = resolve(__dirname, '../prompts/system/v1-core.md');
  const ownerSystemPrompt = await readFile(v2Path, 'utf8');
  const marker = 'CAPABILITY TOOLS (ON-DEMAND';
  const idx = ownerSystemPrompt.indexOf(marker);
  const normalSystemPrompt =
    idx >= 0
      ? `${ownerSystemPrompt.slice(0, idx)}${NORMAL_SERVER_TOOLS_SECTION}`
      : ownerSystemPrompt;
  return { ownerSystemPrompt, normalSystemPrompt };
}

function buildChatFallbackChain(
  primary: ChatModelId,
  fallbacks: readonly string[],
): ChatModelId[] {
  const valid = new Set<string>([
    MODELS.PRIMARY,
    MODELS.FLASH_LITE,
    MODELS.GEMMA_31B,
    MODELS.GEMMA_26B,
  ]);
  const chain: ChatModelId[] = [primary];
  for (const m of fallbacks) {
    if (valid.has(m) && !chain.includes(m as ChatModelId)) {
      chain.push(m as ChatModelId);
    }
  }
  return chain;
}

async function bootstrap(): Promise<void> {
  const startedAt = Date.now();
  const env = loadEnv();
  const ownerGuildIds = parseOwnerGuildIds(env.OWNER_GUILD_ID);
  const { ownerSystemPrompt, normalSystemPrompt } = await loadSystemPrompts();

  // 1. Boot Singletons (Mongo + 3-Tier Multi-Key Gemini Pool + Discord Client)
  const mongo = new MongoConnection(env.MONGO_URI, env.MONGO_DB_NAME);
  await mongo.connect();
  const db = mongo.getDb();
  if (db) {
    await ensureMongoIndexes(db).catch((err) => {
      logger.warn({ err }, 'Startup MongoDB index sync had a non-fatal error');
    });
  }

  const geminiKeyPool = getGeminiKeyPool(env);
  const primaryGeminiClient = geminiKeyPool.getPrimaryClient();
  const discordClient = createDiscordClient({ ownerGuildId: ownerGuildIds });

  // 2. Wire Repositories & Flusher
  const conversationRepo = new MongoConversationRepository(mongo);
  const userRepo = new MongoUserRepository(mongo);
  const guildRepo = new MongoGuildRepository(mongo);
  const quotaRepo = new MongoQuotaRepository(mongo);
  const idempotencyRepo = new MongoIdempotencyRepository(mongo);
  const jobRepo = new MongoJobRepository(mongo);
  const memoryRepo = new MongoMemoryRepository(mongo);
  const episodicRepo = new MongoEpisodicRepository(mongo);
  const guildMemoryRepo = new MongoGuildMemoryRepository(mongo);
  const socialGraphRepo = new MongoSocialGraphRepository(mongo);
  const reminderRepo = new MongoReminderRepository(mongo);
  const usageFlusher = new MongoUsageFlusher(quotaRepo);

  // 3. Wire Gemini & Gemma 4 Adapters onto the shared 3-tier GeminiKeyPool
  const chatChain = buildChatFallbackChain(env.PRIMARY_CHAT_MODEL, env.CHAT_FALLBACK_MODELS);
  logger.info(
    { chatChain, geminiKeyCount: geminiKeyPool.size },
    'Configured 2D (Key x Model) fallback chain with low/minimal thinking',
  );

  const llmAdapter = new GeminiInteractionsAdapter(geminiKeyPool, chatChain);
  const decisionAdapter = new GeminiDecisionsAdapter(geminiKeyPool);
  const filesAdapter = new GeminiFilesAdapter(primaryGeminiClient);
  const embeddingAdapter = new GeminiEmbeddingAdapter(geminiKeyPool);
  const fileSearchAdapter = new MongoKnowledgeSearchAdapter(mongo, embeddingAdapter);
  const memoryExtractorAdapter = new GeminiMemoryExtractorAdapter(geminiKeyPool, {
    mode: env.MEMORY_EXTRACTOR_MODE,
    gemmaExtractModel: env.GEMMA_EXTRACT_MODEL,
    gemmaConsolidateModel: env.GEMMA_CONSOLIDATE_MODEL,
  });

  // 4. Wire Core Domain Services + Memory v2 Subsystem (24 MB hard cap)
  const settingsService = new EffectiveSettingsService(userRepo, guildRepo);
  const quotaService = new DailyQuotaService(quotaRepo, usageFlusher);
  const rateLimiter = new RateLimiterService();
  const budgetGuard = new BudgetGuardService(usageFlusher, quotaRepo, env.MONTHLY_BUDGET_USD);
  await budgetGuard.hydrate();

  const memoryCaches = new MemoryCacheRegistry();
  const ingestQueue = new MemoryIngestQueue(memoryRepo);
  const reconciler = new MemoryReconciler(memoryRepo, embeddingAdapter, memoryExtractorAdapter, memoryCaches);
  const episodicService = new EpisodicService(episodicRepo, memoryCaches);
  const consolidator = new MemoryConsolidator(memoryRepo, embeddingAdapter, memoryExtractorAdapter);
  const profileCards = new ProfileCardService(
    memoryRepo,
    guildMemoryRepo,
    memoryExtractorAdapter,
    memoryCaches,
  );
  const memoryService = new MemoryService(memoryRepo, embeddingAdapter, memoryCaches, reconciler);
  const guildMemoryService = new GuildMemoryService(
    guildMemoryRepo,
    socialGraphRepo,
    memoryRepo,
    memoryCaches,
    profileCards,
  );
  const sessionBatcher = new MemorySessionBatcher(
    ingestQueue,
    memoryRepo,
    memoryExtractorAdapter,
    reconciler,
    consolidator,
    profileCards,
    guildMemoryService,
    memoryCaches,
    episodicService,
  );

  // 5. Wire Action-Multiplexed Capability Packs into Central ToolRegistry
  const discordActions = new DiscordActionsAdapter(discordClient);
  const mediaSearch = new MediaSearchAdapter(env.GIPHY_API_KEY);
  const summaryService = new SummaryService(
    discordActions,
    llmAdapter,
    filesAdapter,
    env.PRIMARY_CHAT_MODEL,
  );
  const toolRegistry = new ToolRegistry()
    .register(new MemoryCapabilityPack(memoryService, guildMemoryService))
    .register(new TimeScheduleCapabilityPack(settingsService, reminderRepo))
    .register(new SummaryCapabilityPack(summaryService))
    .register(new DiscordMsgCapabilityPack(discordActions))
    .register(new DiscordInfoCapabilityPack(discordActions))
    .register(new MediaFindCapabilityPack(mediaSearch, quotaService))
    .register(new WebSearchCapabilityPack(llmAdapter));

  const mediaRouter = new MediaRouterService(ownerGuildIds, filesAdapter);
  const triageService = new TriageService(decisionAdapter);
  const promptAssembler = new PromptAssembler();
  const toolLoop = new ToolLoopOrchestrator(llmAdapter, toolRegistry);
  const presenter = new DiscordStreamPresenter(discordClient);
  const postReplyQueue = new PostReplyQueue(500, 8);

  const orchestrator = new MessageOrchestrator({
    systemPrompt: ownerSystemPrompt,
    normalSystemPrompt,
    primaryChatModel: env.PRIMARY_CHAT_MODEL,
    ownerGuildId: ownerGuildIds,
    enableGoogleSearch: env.ENABLE_GOOGLE_SEARCH,
    enableFileSearch: env.ENABLE_FILE_SEARCH,
    enableMemory: env.ENABLE_MEMORY,
    giphyEnabled: mediaSearch.isGiphyConfigured(),
    fileSearchStoreName: env.FILE_SEARCH_STORE_NAME,
    idempotencyRepo,
    conversationRepo,
    settingsService,
    quotaService,
    rateLimiter,
    budgetGuard,
    mediaRouter,
    triageService,
    promptAssembler,
    toolLoop,
    transport: presenter,
    getLastBotMessage: (chId) => presenter.getLastBotMessage(chId),
    fileSearch: fileSearchAdapter,
    memoryService,
    guildMemoryService,
    sessionBatcher,
    episodicService,
    postReplyQueue,
  });

  const userQueue = new UserQueueService((batch) => orchestrator.handleBatch(batch));

  // 6. Wire Discord Ingestion & Events
  const capabilityGate = new GuildCapabilityGate(ownerGuildIds);
  const normalizer = new DiscordMessageNormalizer(capabilityGate);

  registerReadyEvent(discordClient, env.DISCORD_TOKEN);
  registerGuildCreateEvent(discordClient);
  registerMessageCreateEvent(discordClient, {
    normalizer,
    settingsService,
    userQueue,
    presenter,
    isUserRateLimited: (uid) => rateLimiter.isUserLimited(uid),
  });
  registerInteractionCreateEvent(discordClient, {
    ownerGuildId: ownerGuildIds,
    orchestrator,
    presenter,
    settingsUiDeps: {
      settingsService,
      quotaService,
      conversationRepo,
      memoryService,
      guildMemoryService,
      ownerGuildIds,
    },
  });

  // 7. Start Background Jobs (Usage Flusher, Memory Batcher, Reminder Poller, Cleaner, Watchdog)
  usageFlusher.start();
  if (env.ENABLE_MEMORY) {
    memoryService.startTouchFlusher();
    memoryRepo.startAuditFlusher();
    sessionBatcher.start();
    memoryMetrics.startPeriodicSummary(60_000);
  }

  const reminderPoller = new ReminderPollerJob({
    discordClient,
    reminderRepo,
  });
  reminderPoller.start();

  const cleanerJob = new AppCleanerJob({
    sweepStuckQueues: (ms) => userQueue.sweepStuckQueues(ms),
    sweepRateLimiter: (idleMs, maxEntries) => rateLimiter.sweep(idleMs, maxEntries),
    sweepSettingsCache: () => settingsService.sweepExpired(),
    sweepQuotaCache: () => quotaService.sweepExpired(),
    sweepFilesUriCache: () => filesAdapter.sweepCache(),
    sweepHotIdempotency: () => idempotencyRepo.sweepCache(),
    sweepMediaRouter: () => mediaRouter.sweep(),
    sweepStaleTyping: (ms) => presenter.typingManager.sweepStale(ms),
    sweepToolRateLimits: () => toolRegistry.pruneRateLimits(),
    sweepLastBotMessages: () => presenter.sweepLastBotMessages(),
    pruneKeyPoolBuckets: () => geminiKeyPool.pruneStaleBuckets(),
    sweepEmbeddingCache: () => embeddingAdapter.sweepCache(),
    sweepSettingsUi: () => sweepSettingsUiCaches(),
    sweepBoundInteractions: () => presenter.sweepBoundInteractions(),
  });
  cleanerJob.start();

  const watchdogJob = new MemoryWatchdogJob({
    discordClient,
    ownerGuildId: ownerGuildIds,
    flushNonEssentialCaches: () => {
      filesAdapter.clearCache();
      idempotencyRepo.clearCache();
      embeddingAdapter.clearCache();
      presenter.sweepLastBotMessages();
      toolRegistry.pruneRateLimits();
    },
    flushAllOptionalCaches: () => {
      filesAdapter.clearCache();
      idempotencyRepo.clearCache();
      embeddingAdapter.clearCache();
      settingsService.clearCaches();
      quotaService.clearCaches();
      presenter.clearLastBotMessages();
      toolRegistry.clearRateLimits();
    },
    onMediaUploadsPausedChange: (paused) => {
      mediaRouter.setUploadsPaused(paused);
    },
    onMemoryWarn: () => {
      memoryCaches.shedTier1Warn();
      void ingestQueue.flushToMongo();
    },
    onMemoryHigh: () => {
      memoryCaches.shedTier2High();
      void ingestQueue.flushToMongo();
    },
    onMemoryCritical: () => {
      memoryCaches.shedTier3Critical();
      ingestQueue.pause();
      void ingestQueue.flushToMongo();
    },
    onMemoryRecover: () => {
      memoryCaches.restoreAll();
      ingestQueue.resume();
    },
    onDegradedModeChange: (degraded) => {
      memoryService.setDegradedMode(degraded);
      sessionBatcher.setDegradedMode(degraded);
    },
  });
  watchdogJob.start();

  // 8. Start Fastify HTTP Server (/health + /webhooks/gemini)
  const httpServer = createHttpServer({
    port: env.PORT,
    health: {
      discordClient,
      mongo,
      startedAt,
      getStats: () => {
        const q = userQueue.getStats();
        return {
          queues: {
            activeUserQueues: q.activeUserQueues,
            queuedMessages: q.queuedMessages,
            activeTypingTimers: presenter.typingManager.activeCount,
            memoryIngestQueued: ingestQueue.size,
          },
          caches: {
            rateLimiterBuckets: rateLimiter.bucketCount,
            settingsCache: settingsService.cacheSize,
            quotaCache: quotaService.cacheSize,
            filesUriCache: filesAdapter.getCacheSize(),
            embeddingQueryCache: embeddingAdapter.getCacheSize(),
            hotIdempotency: idempotencyRepo.getCacheSize(),
            memoryV2Bytes: memoryCaches.totalUsedBytes(),
            toolRateLimitEntries: toolRegistry.getRateLimitEntriesCount(),
            lastBotMessages: presenter.lastBotMessageCacheSize,
          },
          watchdog: {
            state: watchdogJob.getState(),
            mediaUploadsPaused: watchdogJob.isMediaUploadsPaused(),
            degradedMode: watchdogJob.isDegradedMode(),
            eventLoopP99Ms: watchdogJob.getEventLoopP99Ms(),
          },
          keyPool: geminiKeyPool.getHealthSnapshot(),
          memoryMetrics: memoryMetrics.snapshot(),
        };
      },
    },
    webhook: {
      webhookSecret: env.GEMINI_WEBHOOK_SECRET,
      discordClient,
      jobRepo,
    },
  });

  await httpServer.start();
  await discordClient.login(env.DISCORD_TOKEN);

  // 9. Graceful Shutdown
  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Graceful shutdown initiated');

    watchdogJob.stop();
    cleanerJob.stop();
    reminderPoller.stop();
    presenter.typingManager.stopAll();
    clearSettingsUiTimers();
    memoryMetrics.stopPeriodicSummary();
    await postReplyQueue.drain(3_000);
    await sessionBatcher.stop();
    await memoryService.stop();
    await memoryRepo.stopAuditFlusher();
    await usageFlusher.stop();
    await httpServer.stop().catch(() => undefined);
    discordClient.destroy();
    await mongo.disconnect();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

bootstrap().catch((err) => {
  logger.fatal({ err }, 'Fatal error during Yunimi bootstrap');
  process.exit(1);
});
