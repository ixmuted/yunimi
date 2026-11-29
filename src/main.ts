import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GeminiDecisionsAdapter } from './adapters/gemini/decisions.adapter.js';
import { GeminiFileSearchAdapter } from './adapters/gemini/file-search.adapter.js';
import { GeminiFilesAdapter } from './adapters/gemini/files.adapter.js';
import { getGeminiClient } from './adapters/gemini/gemini.client.js';
import { GeminiInteractionsAdapter } from './adapters/gemini/interactions.adapter.js';
import { MongoConnection } from './adapters/mongo/mongo.connection.js';
import { MongoConversationRepository } from './adapters/mongo/repositories/conversation.repo.js';
import { MongoGuildRepository } from './adapters/mongo/repositories/guild.repo.js';
import { MongoIdempotencyRepository } from './adapters/mongo/repositories/idempotency.repo.js';
import { MongoJobRepository } from './adapters/mongo/repositories/job.repo.js';
import { MongoQuotaRepository } from './adapters/mongo/repositories/quota.repo.js';
import { MongoUserRepository } from './adapters/mongo/repositories/user.repo.js';
import { MongoUsageFlusher } from './adapters/mongo/usage-flusher.js';
import { loadEnv } from './config/env.schema.js';
import { ToolLoopOrchestrator } from './core/agent/tool-loop.orchestrator.js';
import { TimeToolsExecutor } from './core/agent/tools/time.tools.js';
import { MediaRouterService } from './core/conversation/media-router.service.js';
import { PromptAssembler } from './core/conversation/prompt-assembler.js';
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
import { logger } from './shared/logger.js';
import { createDiscordClient } from './transport/discord/client.factory.js';
import { registerInteractionCreateEvent } from './transport/discord/events/interactionCreate.event.js';
import { registerMessageCreateEvent } from './transport/discord/events/messageCreate.event.js';
import { registerReadyEvent } from './transport/discord/events/ready.event.js';
import { GuildCapabilityGate } from './transport/discord/ingestion/guild-capability.gate.js';
import { DiscordMessageNormalizer } from './transport/discord/ingestion/message-normalizer.js';
import { DiscordStreamPresenter } from './transport/discord/presenters/stream-presenter.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

async function loadSystemPrompt(): Promise<string> {
  const promptPath = resolve(__dirname, '../prompts/system/v1-core.md');
  return readFile(promptPath, 'utf8');
}

async function bootstrap(): Promise<void> {
  const startedAt = Date.now();
  const env = loadEnv();
  const systemPrompt = await loadSystemPrompt();

  // 1. Boot Singletons
  const mongo = new MongoConnection(env.MONGO_URI, env.MONGO_DB_NAME);
  await mongo.connect();

  const geminiClient = getGeminiClient(env);
  const discordClient = createDiscordClient({ ownerGuildId: env.OWNER_GUILD_ID });

  // 2. Wire Repositories & Flusher
  const conversationRepo = new MongoConversationRepository(mongo);
  const userRepo = new MongoUserRepository(mongo);
  const guildRepo = new MongoGuildRepository(mongo);
  const quotaRepo = new MongoQuotaRepository(mongo);
  const idempotencyRepo = new MongoIdempotencyRepository(mongo);
  const jobRepo = new MongoJobRepository(mongo);
  const usageFlusher = new MongoUsageFlusher(quotaRepo);

  // 3. Wire Gemini Adapters
  const llmAdapter = new GeminiInteractionsAdapter(geminiClient);
  const decisionAdapter = new GeminiDecisionsAdapter(geminiClient);
  const filesAdapter = new GeminiFilesAdapter(geminiClient);
  const fileSearchAdapter = new GeminiFileSearchAdapter(geminiClient);

  // 4. Wire Core Domain Services
  const settingsService = new EffectiveSettingsService(userRepo, guildRepo);
  const quotaService = new DailyQuotaService(quotaRepo, usageFlusher);
  const rateLimiter = new RateLimiterService();
  const budgetGuard = new BudgetGuardService(usageFlusher, quotaRepo, env.MONTHLY_BUDGET_USD);
  await budgetGuard.hydrate();

  const mediaRouter = new MediaRouterService(env.OWNER_GUILD_ID, filesAdapter);
  const triageService = new TriageService(decisionAdapter);
  const promptAssembler = new PromptAssembler();
  const timeTools = new TimeToolsExecutor(settingsService);
  const toolLoop = new ToolLoopOrchestrator(llmAdapter, timeTools);
  const presenter = new DiscordStreamPresenter(discordClient);

  const orchestrator = new MessageOrchestrator({
    systemPrompt,
    ownerGuildId: env.OWNER_GUILD_ID,
    enableGoogleSearch: env.ENABLE_GOOGLE_SEARCH,
    enableFileSearch: env.ENABLE_FILE_SEARCH,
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
    fileSearch: fileSearchAdapter,
  });

  const userQueue = new UserQueueService((batch) => orchestrator.handleBatch(batch));

  // 5. Wire Discord Ingestion & Events
  const capabilityGate = new GuildCapabilityGate(env.OWNER_GUILD_ID);
  const normalizer = new DiscordMessageNormalizer(capabilityGate);

  registerReadyEvent(discordClient);
  registerMessageCreateEvent(discordClient, {
    normalizer,
    settingsService,
    userQueue,
    presenter,
  });
  registerInteractionCreateEvent(discordClient, {
    ownerGuildId: env.OWNER_GUILD_ID,
    orchestrator,
    settingsService,
    settingsUiDeps: {
      settingsService,
      quotaService,
      conversationRepo,
    },
  });

  // 6. Start Background Cleaners & Memory Watchdog
  usageFlusher.start();

  const cleanerJob = new AppCleanerJob({
    sweepStuckQueues: (ms) => userQueue.sweepStuckQueues(ms),
    sweepRateLimiter: (idleMs, maxEntries) => rateLimiter.sweep(idleMs, maxEntries),
    sweepSettingsCache: () => settingsService.sweepExpired(),
    sweepQuotaCache: () => quotaService.sweepExpired(),
    sweepFilesUriCache: () => filesAdapter.sweepCache(),
    sweepHotIdempotency: () => idempotencyRepo.sweepCache(),
    sweepMediaRouter: () => mediaRouter.sweep(),
    sweepStaleTyping: (ms) => presenter.typingManager.sweepStale(ms),
  });
  cleanerJob.start();

  const watchdogJob = new MemoryWatchdogJob({
    discordClient,
    ownerGuildId: env.OWNER_GUILD_ID,
    flushNonEssentialCaches: () => {
      filesAdapter.clearCache();
      idempotencyRepo.clearCache();
    },
    flushAllOptionalCaches: () => {
      filesAdapter.clearCache();
      idempotencyRepo.clearCache();
      settingsService.clearCaches();
    },
    onMediaUploadsPausedChange: (paused) => {
      mediaRouter.setUploadsPaused(paused);
    },
  });
  watchdogJob.start();

  // 7. Start Fastify HTTP Server (/health + /webhooks/gemini)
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
          },
          caches: {
            rateLimiterBuckets: rateLimiter.bucketCount,
            settingsCache: settingsService.cacheSize,
            quotaCache: quotaService.cacheSize,
            filesUriCache: filesAdapter.getCacheSize(),
            hotIdempotency: idempotencyRepo.getCacheSize(),
          },
          watchdog: {
            state: watchdogJob.getState(),
            mediaUploadsPaused: watchdogJob.isMediaUploadsPaused(),
          },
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

  // 8. Graceful Shutdown
  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Graceful shutdown initiated');

    watchdogJob.stop();
    cleanerJob.stop();
    presenter.typingManager.stopAll();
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
