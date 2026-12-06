import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GeminiDecisionsAdapter } from './adapters/gemini/decisions.adapter.js';
import { GeminiEmbeddingAdapter } from './adapters/gemini/embedding.adapter.js';
import { GeminiFilesAdapter } from './adapters/gemini/files.adapter.js';
import { getGeminiKeyPool } from './adapters/gemini/gemini.client.js';
import { GeminiInteractionsAdapter } from './adapters/gemini/interactions.adapter.js';
import { GeminiMemoryExtractorAdapter } from './adapters/gemini/memory-extractor.adapter.js';
import { GroqAdapter } from './adapters/groq/groq.adapter.js';
import { ensureMongoIndexes } from './adapters/mongo/index-manager.js';
import { YUNIMI_MIGRATIONS } from './adapters/mongo/migrations/index.js';
import { MongoMigrationRunner } from './adapters/mongo/migrations/migration.runner.js';
import { MongoConnection } from './adapters/mongo/mongo.connection.js';
import { createMemorySystem } from './bootstrap/memory.factory.js';
import { createRepositories } from './bootstrap/repositories.factory.js';
import { createToolSystem } from './bootstrap/tools.factory.js';
import { loadEnv, parseGroqApiKeys, parseOwnerGuildIds, parseOwnerUserIds } from './config/env.schema.js';
import {
  DEFAULT_CHAT_FALLBACK_CHAIN,
  DEFAULT_GROQ_FAST_CHAIN,
  DISABLED_CHAT_MODELS,
  MODELS,
  isGroqModel,
  type ChatModelId,
  type GroqModelId,
} from './config/models.config.js';
import { ToolLoopOrchestrator } from './core/agent/tool-loop.orchestrator.js';
import { MediaRouterService } from './core/conversation/media-router.service.js';
import { PromptAssembler } from './core/conversation/prompt-assembler.js';
import { memoryMetrics } from './core/memory/memory-metrics.js';
import { PostReplyQueue } from './core/memory/post-reply-queue.js';
import { MessageOrchestrator } from './core/pipeline/message-orchestrator.js';
import { TriageService } from './core/pipeline/triage.service.js';
import { UserQueueService } from './core/pipeline/user-queue.service.js';
import { BudgetGuardService } from './core/quota/budget-guard.service.js';
import { DailyQuotaService } from './core/quota/daily-quota.service.js';
import { RateLimiterService } from './core/quota/rate-limiter.service.js';
import { EffectiveSettingsService } from './core/settings/effective-settings.service.js';
import { createHttpServer } from './http/server.js';
import { AppCleanerJob } from './jobs/app-cleaner.job.js';
import { MemoryWatchdogJob } from './jobs/memory-watchdog.job.js';
import { ReminderPollerJob } from './jobs/reminder-poller.job.js';
import { ApiKeyCryptoService } from './shared/api-key-crypto.js';
import { logger } from './shared/logger.js';
import { createDiscordClient } from './transport/discord/client.factory.js';
import {
  clearSettingsUiTimers,
  sweepSettingsUiCaches,
} from './transport/discord/components/settings-v2.ui.js';
import { registerGuildCreateEvent } from './transport/discord/events/guildCreate.event.js';
import { registerInteractionCreateEvent } from './transport/discord/events/interactionCreate.event.js';
import { registerMessageCreateEvent } from './transport/discord/events/messageCreate.event.js';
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
  fastSystemPrompt: string;
}> {
  const v2Path = resolve(__dirname, '../prompts/system/v1-core.md');
  const ownerSystemPrompt = await readFile(v2Path, 'utf8');
  const marker = 'CAPABILITY TOOLS (ON-DEMAND';
  const idx = ownerSystemPrompt.indexOf(marker);
  const normalSystemPrompt =
    idx >= 0
      ? `${ownerSystemPrompt.slice(0, idx)}${NORMAL_SERVER_TOOLS_SECTION}`
      : ownerSystemPrompt;
  const memMarker = 'MEMORY, PRIVACY LATTICE';
  const memIdx = ownerSystemPrompt.indexOf(memMarker);
  const fastSystemPrompt =
    memIdx >= 0
      ? ownerSystemPrompt.slice(0, memIdx).trimEnd()
      : idx >= 0
        ? ownerSystemPrompt.slice(0, idx).trimEnd()
        : ownerSystemPrompt;
  return { ownerSystemPrompt, normalSystemPrompt, fastSystemPrompt };
}

function buildGroqFastChain(models: readonly string[]): GroqModelId[] {
  const chain: GroqModelId[] = [];
  for (const m of models) {
    if (isGroqModel(m) && !chain.includes(m as GroqModelId)) {
      chain.push(m as GroqModelId);
    }
  }
  return chain.length > 0 ? chain : [...DEFAULT_GROQ_FAST_CHAIN];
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
  const chain: ChatModelId[] = [];
  if (valid.has(primary) && !DISABLED_CHAT_MODELS.has(primary)) {
    chain.push(primary);
  }
  for (const m of fallbacks) {
    if (
      valid.has(m) &&
      !DISABLED_CHAT_MODELS.has(m as ChatModelId) &&
      !chain.includes(m as ChatModelId)
    ) {
      chain.push(m as ChatModelId);
    }
  }
  return chain.length > 0 ? chain : [...DEFAULT_CHAT_FALLBACK_CHAIN];
}

async function bootstrap(): Promise<void> {
  const startedAt = Date.now();
  const env = loadEnv();
  const ownerGuildIds = parseOwnerGuildIds(env.OWNER_GUILD_ID);
  const ownerUserIds = parseOwnerUserIds(env.OWNER_USER_ID);
  const { ownerSystemPrompt, normalSystemPrompt, fastSystemPrompt } = await loadSystemPrompts();

  // 1. Boot Singletons (Mongo + 3-Tier Multi-Key Gemini Pool + Discord Client)
  const mongo = new MongoConnection(env.MONGO_URI, env.MONGO_DB_NAME);
  await mongo.connect();
  const db = mongo.getDb();
  if (db) {
    await ensureMongoIndexes(db).catch((err) => {
      logger.warn({ err }, 'Startup MongoDB index sync had a non-fatal error');
    });
    if (env.AUTO_RUN_MIGRATIONS) {
      const migrationRunner = new MongoMigrationRunner(db, YUNIMI_MIGRATIONS);
      const migrationSummary = await migrationRunner.up();
      if (migrationSummary.applied.length > 0) {
        logger.info(migrationSummary, 'Startup MongoDB migrations applied');
      }
    }
  }

  const geminiKeyPool = getGeminiKeyPool(env);
  const primaryGeminiClient = geminiKeyPool.getPrimaryClient();
  const discordClient = createDiscordClient({ ownerGuildId: ownerGuildIds });

  // 2. Wire Repositories, Core Services & Gemini Adapters
  const apiKeyCrypto = await ApiKeyCryptoService.initialize({
    rsaPrivateKeyPem: env.API_KEY_RSA_PRIVATE_KEY,
    db,
    masterSecret: `${env.MONGO_URI}:${env.DISCORD_TOKEN}`,
  });
  const repos = createRepositories(mongo, apiKeyCrypto);
  const settingsService = new EffectiveSettingsService(repos.userRepo, repos.guildRepo);
  const quotaService = new DailyQuotaService(repos.quotaRepo, repos.usageFlusher);
  const rateLimiter = new RateLimiterService();
  const budgetGuard = new BudgetGuardService(repos.usageFlusher, repos.quotaRepo, env.MONTHLY_BUDGET_USD);

  const chatChain = buildChatFallbackChain(env.PRIMARY_CHAT_MODEL, env.CHAT_FALLBACK_MODELS);
  const activePrimaryChatModel = chatChain[0] ?? MODELS.GEMMA_31B;
  const llmAdapter = new GeminiInteractionsAdapter(geminiKeyPool, chatChain);
  const groqApiKeys = parseGroqApiKeys(env);
  const groqFastChain = buildGroqFastChain(env.GROQ_FAST_MODELS);
  const fastLlmAdapter = new GroqAdapter({
    apiKeys: groqApiKeys,
    models: groqFastChain,
  });
  const decisionAdapter = new GeminiDecisionsAdapter(geminiKeyPool);
  const filesAdapter = new GeminiFilesAdapter(primaryGeminiClient);
  const embeddingAdapter = new GeminiEmbeddingAdapter(geminiKeyPool);
  const memoryExtractorAdapter = new GeminiMemoryExtractorAdapter(geminiKeyPool, {
    mode: env.MEMORY_EXTRACTOR_MODE,
    gemmaExtractModel: env.GEMMA_EXTRACT_MODEL,
    gemmaConsolidateModel: env.GEMMA_CONSOLIDATE_MODEL,
  });

  // 3. Wire Memory v2.2 Subsystem & Capability Tool Registry
  const mem = createMemorySystem(repos, embeddingAdapter, memoryExtractorAdapter);
  const { toolRegistry, giphyEnabled } = createToolSystem({
    discordClient,
    llmAdapter,
    filesAdapter,
    primaryChatModel: activePrimaryChatModel,
    giphyApiKey: env.GIPHY_API_KEY,
    memoryService: mem.memoryService,
    guildMemoryService: mem.guildMemoryService,
    settingsService,
    reminderRepo: repos.reminderRepo,
    quotaService,
  });

  // 4. Wire Pipeline & Discord Transport
  const mediaRouter = new MediaRouterService(ownerGuildIds, filesAdapter);
  const triageService = new TriageService(decisionAdapter);
  const promptAssembler = new PromptAssembler();
  const toolLoop = new ToolLoopOrchestrator(llmAdapter, toolRegistry);
  const presenter = new DiscordStreamPresenter(discordClient);
  const postReplyQueue = new PostReplyQueue(500, 8);

  const orchestrator = new MessageOrchestrator({
    systemPrompt: ownerSystemPrompt,
    normalSystemPrompt,
    fastSystemPrompt,
    fastLlm: fastLlmAdapter,
    primaryChatModel: activePrimaryChatModel,
    ownerGuildId: ownerGuildIds,
    ownerUserId: ownerUserIds,
    enableGoogleSearch: env.ENABLE_GOOGLE_SEARCH,
    enableFileSearch: env.ENABLE_FILE_SEARCH,
    enableMemory: env.ENABLE_MEMORY,
    giphyEnabled,
    fileSearchStoreName: env.FILE_SEARCH_STORE_NAME,
    idempotencyRepo: repos.idempotencyRepo,
    conversationRepo: repos.conversationRepo,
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
    fileSearch: repos.fileSearchAdapter,
    memoryService: mem.memoryService,
    guildMemoryService: mem.guildMemoryService,
    sessionBatcher: mem.sessionBatcher,
    episodicService: mem.episodicService,
    postReplyQueue,
  });

  const userQueue = new UserQueueService((batch) => orchestrator.handleBatch(batch));
  const normalizer = new DiscordMessageNormalizer(new GuildCapabilityGate(ownerGuildIds), ownerUserIds);

  registerReadyEvent(discordClient, env.DISCORD_TOKEN);
  registerGuildCreateEvent(discordClient, ownerGuildIds);
  registerMessageCreateEvent(discordClient, {
    normalizer,
    settingsService,
    userQueue,
    presenter,
    isUserRateLimited: (uid) => rateLimiter.isUserLimited(uid),
  });
  registerInteractionCreateEvent(discordClient, {
    ownerGuildId: ownerGuildIds,
    ownerUserId: ownerUserIds,
    orchestrator,
    presenter,
    settingsUiDeps: {
      settingsService,
      quotaService,
      conversationRepo: repos.conversationRepo,
      memoryService: mem.memoryService,
      guildMemoryService: mem.guildMemoryService,
      ownerGuildIds,
      ownerUserIds,
    },
  });

  // 5. Start Background Jobs
  repos.usageFlusher.start();
  if (env.ENABLE_MEMORY) {
    mem.memoryService.startTouchFlusher();
    repos.memoryRepo.startAuditFlusher();
    mem.sessionBatcher.start();
    memoryMetrics.startPeriodicSummary(60_000);
  }

  const reminderPoller = new ReminderPollerJob({ discordClient, reminderRepo: repos.reminderRepo });
  reminderPoller.start();

  const cleanerJob = new AppCleanerJob({
    sweepStuckQueues: (ms) => userQueue.sweepStuckQueues(ms),
    sweepRateLimiter: (idleMs, maxEntries) => rateLimiter.sweep(idleMs, maxEntries),
    sweepSettingsCache: () => settingsService.sweepExpired(),
    sweepQuotaCache: () => quotaService.sweepExpired(),
    sweepFilesUriCache: () => filesAdapter.sweepCache(),
    sweepHotIdempotency: () => repos.idempotencyRepo.sweepCache(),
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
      repos.idempotencyRepo.clearCache();
      embeddingAdapter.clearCache();
      presenter.sweepLastBotMessages();
      toolRegistry.pruneRateLimits();
    },
    flushAllOptionalCaches: () => {
      filesAdapter.clearCache();
      repos.idempotencyRepo.clearCache();
      embeddingAdapter.clearCache();
      settingsService.clearCaches();
      quotaService.clearCaches();
      presenter.clearLastBotMessages();
      toolRegistry.clearRateLimits();
    },
    onMediaUploadsPausedChange: (paused) => mediaRouter.setUploadsPaused(paused),
    onMemoryWarn: () => {
      mem.memoryCaches.shedTier1Warn();
      void mem.ingestQueue.flushToMongo();
    },
    onMemoryHigh: () => {
      mem.memoryCaches.shedTier2High();
      void mem.ingestQueue.flushToMongo();
    },
    onMemoryCritical: () => {
      mem.memoryCaches.shedTier3Critical();
      mem.ingestQueue.pause();
      void mem.ingestQueue.flushToMongo();
    },
    onMemoryRecover: () => {
      mem.memoryCaches.restoreAll();
      mem.ingestQueue.resume();
    },
    onDegradedModeChange: (degraded) => {
      mem.memoryService.setDegradedMode(degraded);
      mem.sessionBatcher.setDegradedMode(degraded);
    },
  });
  watchdogJob.start();

  // 6. Start HTTP Server (/health + /webhooks/gemini) & Login Discord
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
            memoryIngestQueued: mem.ingestQueue.size,
          },
          caches: {
            rateLimiterBuckets: rateLimiter.bucketCount,
            settingsCache: settingsService.cacheSize,
            quotaCache: quotaService.cacheSize,
            filesUriCache: filesAdapter.getCacheSize(),
            embeddingQueryCache: embeddingAdapter.getCacheSize(),
            hotIdempotency: repos.idempotencyRepo.getCacheSize(),
            memoryV2Bytes: mem.memoryCaches.totalUsedBytes(),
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
      jobRepo: repos.jobRepo,
    },
  });

  await httpServer.start();
  await discordClient.login(env.DISCORD_TOKEN);

  // 7. Graceful Shutdown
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
    await mem.sessionBatcher.stop();
    await mem.memoryService.stop();
    await repos.memoryRepo.stopAuditFlusher();
    await repos.usageFlusher.stop();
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
