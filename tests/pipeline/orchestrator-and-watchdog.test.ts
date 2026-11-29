import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { LIMITS } from '../../src/config/limits.config.js';
import { TimeScheduleCapabilityPack } from '../../src/core/agent/tools/packs/time-schedule.pack.js';
import { ToolLoopOrchestrator } from '../../src/core/agent/tool-loop.orchestrator.js';
import { ToolRegistry } from '../../src/core/agent/tools/tool-registry.js';
import { MediaRouterService } from '../../src/core/conversation/media-router.service.js';
import { PromptAssembler } from '../../src/core/conversation/prompt-assembler.js';
import { MemoryCacheRegistry } from '../../src/core/memory/memory.caches.js';
import { defaultRelationship } from '../../src/core/memory/profile-card.service.js';
import { MessageOrchestrator } from '../../src/core/pipeline/message-orchestrator.js';
import { TriageService } from '../../src/core/pipeline/triage.service.js';
import { UserQueueService } from '../../src/core/pipeline/user-queue.service.js';
import type { ILlmPort, LlmStreamEvent } from '../../src/core/ports/llm.port.js';
import type {
  ConversationMessage,
  DailyUsageSnapshot,
  GuildSettings,
  IConversationRepository,
  IGuildRepository,
  IIdempotencyRepository,
  IQuotaRepository,
  IUsageFlusher,
  IUserRepository,
  UsageDelta,
  UserSettings,
} from '../../src/core/ports/storage.port.js';
import type { ITransportPort } from '../../src/core/ports/transport.port.js';
import { BudgetGuardService } from '../../src/core/quota/budget-guard.service.js';
import { DailyQuotaService } from '../../src/core/quota/daily-quota.service.js';
import { RateLimiterService } from '../../src/core/quota/rate-limiter.service.js';
import { EffectiveSettingsService } from '../../src/core/settings/effective-settings.service.js';
import { verifyWebhookHmac } from '../../src/http/routes/gemini-webhook.route.js';
import { MemoryWatchdogJob } from '../../src/jobs/memory-watchdog.job.js';
import { formatUtcResetCountdown, getUtcDateKey } from '../../src/shared/date.helpers.js';
import { chunkDiscordText } from '../../src/shared/text.helpers.js';
import { GuildCapabilityGate } from '../../src/transport/discord/ingestion/guild-capability.gate.js';
import {
  makeFakeDiscordClient,
  makeMockFiles,
  makeNormalizedMessage,
} from '../helpers/fixtures.js';

describe('Pipeline, Quota, Watchdog (3-Tier + Lag) & Webhook', () => {
  it('runs MemoryWatchdogJob 3-tier shedding (warn/high/critical/recover), event-loop lag guard, and webhook HMAC', () => {
    let rss = 210;
    let p99 = 10;
    let paused = false;
    let degraded = false;

    const caches = new MemoryCacheRegistry();
    caches.profileCard.set('u-1', {
      _id: 'u-1',
      card: 'Prefers TypeScript',
      relationship: defaultRelationship(new Date()),
      countsByKind: { preference: 1 },
      factsVersion: 1,
      builtAt: new Date(),
    });
    caches.socialEdge.set('g1:u1:u2', {
      _id: 'g1:u1:u2',
      guildId: 'g1',
      users: ['u1', 'u2'],
      relationType: 'friends',
      sentiment: 0.8,
      summary: 'good friends',
      status: 'active',
      recentEvents: [],
      confidence: 0.9,
      lastMentionedAt: new Date(),
      updatedAt: new Date(),
    });
    caches.guildMember.set('g1:u1', {
      _id: 'g1:u1',
      guildId: 'g1',
      userId: 'u1',
      displayName: 'Alex',
      rolesSnapshot: ['Dev'],
      badges: [],
      serverFacts: ['Builds bots'],
      updatedAt: new Date(),
    });

    const watchdog = new MemoryWatchdogJob({
      discordClient: makeFakeDiscordClient(),
      ownerGuildId: 'owner-guild',
      flushNonEssentialCaches: () => undefined,
      flushAllOptionalCaches: () => undefined,
      onMediaUploadsPausedChange: (p) => {
        paused = p;
      },
      onMemoryWarn: () => caches.shedTier1Warn(),
      onMemoryHigh: () => caches.shedTier2High(),
      onMemoryCritical: () => caches.shedTier3Critical(),
      onMemoryRecover: () => caches.restoreAll(),
      onDegradedModeChange: (d) => {
        degraded = d;
      },
      getRssMb: () => rss,
      getEventLoopP99Ms: () => p99,
    });

    expect(watchdog.checkOnce().state).toBe('normal');

    rss = 265;
    expect(watchdog.checkOnce().state).toBe('warn');
    expect(caches.socialEdge.stats().entries).toBe(0);
    expect(caches.profileCard.get('u-1')).toBeDefined();

    rss = 290;
    expect(watchdog.checkOnce().state).toBe('high');
    expect(caches.guildMember.stats().entries).toBe(0);
    expect(caches.profileCard.get('u-1')).toBeDefined();

    rss = 305;
    expect(watchdog.checkOnce().state).toBe('critical');
    expect(paused).toBe(true);
    expect(caches.profileCard.stats().maxBytes).toBe(
      Math.floor(LIMITS.MEMORY_V2.PROFILE_CARD_CAP_BYTES * 0.25),
    );
    expect(caches.profileCard.get('u-1')).toBeDefined();

    p99 = 95;
    watchdog.checkOnce();
    expect(degraded).toBe(true);

    p99 = 25;
    rss = 215;
    expect(watchdog.checkOnce().state).toBe('normal');
    expect(paused).toBe(false);
    expect(degraded).toBe(false);
    expect(caches.profileCard.stats().maxBytes).toBe(LIMITS.MEMORY_V2.PROFILE_CARD_CAP_BYTES);

    const ts = String(Math.floor(Date.now() / 1000));
    const payload = Buffer.from('{"event":"interaction.complete"}');
    const sig = createHmac('sha256', 'secret-key').update(`${ts}.`).update(payload).digest('hex');
    expect(verifyWebhookHmac('secret-key', ts, payload, sig)).toBe(true);
    expect(verifyWebhookHmac('secret-key', ts, payload, 'a'.repeat(64))).toBe(false);
  });

  it('enforces 1,000/day UTC quota, Owner-Server gate, chunking, and full orchestrator flow', async () => {
    const gate = new GuildCapabilityGate('owner-guild');
    expect(gate.evaluate('owner-guild').allowMedia).toBe(true);
    expect(gate.evaluate('other-guild').allowMedia).toBe(false);
    expect(chunkDiscordText('a'.repeat(4500), 2000).length).toBe(3);

    const quotaStore = new Map<string, number>();
    const quotaRepo: IQuotaRepository = {
      getDailyUsage: async (date, scopeType, scopeId): Promise<DailyUsageSnapshot | null> => {
        const count = quotaStore.get(`${date}:${scopeType}:${scopeId}`) ?? 0;
        return count > 0
          ? { date, scopeType, scopeId, msgCount: count, inputTokens: 0, cachedTokens: 0, outputTokens: 0, thoughtTokens: 0, decisionTokens: 0, estimatedCostUsd: 0 }
          : null;
      },
      getMonthlySpendUsd: async () => 0,
      bulkIncrementUsage: async (deltas: UsageDelta[]) => {
        for (const d of deltas) {
          const k = `${d.date}:${d.scopeType}:${d.scopeId}`;
          quotaStore.set(k, (quotaStore.get(k) ?? 0) + (d.msgCount ?? 0));
        }
      },
    };
    const flusher: IUsageFlusher = {
      enqueue: (d) => {
        const k = `${d.date}:${d.scopeType}:${d.scopeId}`;
        quotaStore.set(k, (quotaStore.get(k) ?? 0) + (d.msgCount ?? 0));
      },
      flush: async () => undefined,
      start: () => undefined,
      stop: async () => undefined,
    };

    const today = getUtcDateKey();
    quotaStore.set(`${today}:user:user-quota`, 1000);
    const quotaSvc = new DailyQuotaService(quotaRepo, flusher);
    const blocked = await quotaSvc.checkAndConsume('user-quota', null);
    expect(blocked.allowed).toBe(false);
    expect(formatUtcResetCountdown(new Date('2026-11-29T22:30:00Z'))).toBe('1h 30m');

    const userRepo: IUserRepository = {
      getById: async () => null,
      upsert: async (id) => ({
        userId: id,
        schemaVersion: 2,
        timezone: 'UTC',
        responseFormat: 'text',
        continuousReply: true,
        memoryEnabled: false,
        memoryIncludeSensitive: false,
        memoryShowFooter: true,
        memoryVersion: 1,
        updatedAt: new Date(),
      } satisfies UserSettings),
    };
    const guildRepo: IGuildRepository = {
      getById: async () => null,
      upsert: async (id) => ({
        guildId: id,
        schemaVersion: 2,
        serverOverride: false,
        responseFormat: 'text',
        allowedChannels: [],
        continuousChannels: [],
        memoryAllowed: true,
        serverMemoryEnabled: false,
        updatedAt: new Date(),
      } satisfies GuildSettings),
    };

    const convStore: ConversationMessage[] = [];
    const convRepo: IConversationRepository = {
      getRecent: async () => [...convStore],
      append: async (_key, msgs) => void convStore.push(...msgs),
      clear: async () => undefined,
      clearByPrefix: async () => 0,
    };
    const idempRepo: IIdempotencyRepository = {
      tryAcquire: async () => true,
      sweepCache: () => 0,
      clearCache: () => undefined,
      getCacheSize: () => 0,
    };
    const finalized: string[] = [];
    const transport: ITransportPort = {
      startStreamReply: async () => ({
        update: vi.fn().mockResolvedValue(undefined),
        finalize: async (c) => void finalized.push(c),
        fail: vi.fn().mockResolvedValue(undefined),
        stopTyping: vi.fn(),
      }),
      sendNotice: vi.fn().mockResolvedValue(undefined),
    };
    const mockLlm: ILlmPort = {
      createInteraction: vi.fn(),
      deleteInteraction: vi.fn(),
      async *streamInteraction(): AsyncIterable<LlmStreamEvent> {
        yield { type: 'text_delta', text: 'Hello from Yunimi!' };
        yield {
          type: 'completed',
          result: {
            interactionId: 'int-1',
            modelUsed: 'gemini-4-hydrogen',
            text: 'Hello from Yunimi!',
            toolCalls: [],
            citations: [],
            usage: { inputTokens: 20, cachedTokens: 0, thoughtTokens: 0, outputTokens: 5 },
          },
        };
      },
    };

    const settingsService = new EffectiveSettingsService(userRepo, guildRepo);
    const orchestrator = new MessageOrchestrator({
      systemPrompt: 'sys',
      ownerGuildId: 'owner-guild',
      enableGoogleSearch: false,
      enableFileSearch: false,
      idempotencyRepo: idempRepo,
      conversationRepo: convRepo,
      settingsService,
      quotaService: quotaSvc,
      rateLimiter: new RateLimiterService(),
      budgetGuard: new BudgetGuardService(flusher, quotaRepo, 10),
      mediaRouter: new MediaRouterService('owner-guild', makeMockFiles()),
      triageService: new TriageService({
        triage: async () => ({
          isSevereViolation: false,
          isPromptInjection: false,
          thinkingLevel: 'low',
          needsUrlContext: false,
          needsGoogleSearch: false,
          memoryWorthy: false,
          decisionTokens: 12,
        }),
      }),
      promptAssembler: new PromptAssembler(),
      toolLoop: new ToolLoopOrchestrator(
        mockLlm,
        new ToolRegistry().register(new TimeScheduleCapabilityPack(settingsService)),
      ),
      transport,
    });

    await orchestrator.handleMessage(makeNormalizedMessage());
    expect(finalized).toEqual(['Hello from Yunimi!']);
    expect(convStore).toHaveLength(2);

    const queue = new UserQueueService(async () => undefined, 5, 50);
    for (let i = 0; i < 5; i++) {
      expect(queue.enqueue(makeNormalizedMessage({ messageId: `m-${i}` })).accepted).toBe(true);
    }
    expect(queue.enqueue(makeNormalizedMessage({ messageId: 'm-6' })).accepted).toBe(false);
    queue.sweepStuckQueues(0);
  });
});
