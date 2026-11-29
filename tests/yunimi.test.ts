import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { LIMITS } from '../src/config/limits.config.js';
import { MODELS } from '../src/config/models.config.js';
import { GEMINI_SAFETY_SETTINGS } from '../src/config/safety.config.js';
import { ToolLoopOrchestrator } from '../src/core/agent/tool-loop.orchestrator.js';
import {
  TIME_TOOL_DECLARATIONS,
  TimeToolsExecutor,
} from '../src/core/agent/tools/time.tools.js';
import { MediaRouterService } from '../src/core/conversation/media-router.service.js';
import { PromptAssembler } from '../src/core/conversation/prompt-assembler.js';
import { MessageOrchestrator } from '../src/core/pipeline/message-orchestrator.js';
import { TriageService } from '../src/core/pipeline/triage.service.js';
import { UserQueueService } from '../src/core/pipeline/user-queue.service.js';
import type { IFilesPort } from '../src/core/ports/files.port.js';
import type { ILlmPort, LlmCreateParams, LlmStreamEvent } from '../src/core/ports/llm.port.js';
import type {
  ConversationMessage,
  GuildSettings,
  IConversationRepository,
  IGuildRepository,
  IIdempotencyRepository,
  IQuotaRepository,
  IUsageFlusher,
  IUserRepository,
  UsageDelta,
  UserSettings,
} from '../src/core/ports/storage.port.js';
import type {
  ITransportPort,
  NormalizedMessage,
  StreamReplyHandle,
} from '../src/core/ports/transport.port.js';
import { BudgetGuardService } from '../src/core/quota/budget-guard.service.js';
import { DailyQuotaService } from '../src/core/quota/daily-quota.service.js';
import { RateLimiterService } from '../src/core/quota/rate-limiter.service.js';
import { EffectiveSettingsService } from '../src/core/settings/effective-settings.service.js';
import { verifyWebhookHmac } from '../src/http/routes/gemini-webhook.route.js';
import { MemoryWatchdogJob } from '../src/jobs/memory-watchdog.job.js';
import { formatUtcResetCountdown, getUtcDateKey } from '../src/shared/date.helpers.js';
import { chunkDiscordText } from '../src/shared/text.helpers.js';
import { GuildCapabilityGate } from '../src/transport/discord/ingestion/guild-capability.gate.js';

function makeNormalizedMessage(overrides: Partial<NormalizedMessage> = {}): NormalizedMessage {
  return {
    messageId: 'msg-1',
    channelId: 'ch-1',
    guildId: 'owner-guild',
    isDm: false,
    isOwnerGuild: true,
    authorId: 'user-1',
    authorName: 'Alice',
    authorUsername: 'alice',
    timestampIso: '2026-11-29T12:00:00.000Z',
    content: 'hello yunimi',
    cleanContent: 'hello yunimi',
    forwards: [],
    media: [],
    skippedMediaCount: 0,
    mediaWarnings: [],
    detectedUrls: [],
    isDirectMention: true,
    ...overrides,
  };
}

describe('Yunimi Core Architecture & All 4 Stages', () => {
  it('enforces strictly 3 models and low-guard harassment safety config', () => {
    expect(Object.values(MODELS)).toEqual([
      'gemini-4-hydrogen',
      'gemini-decision-1',
      'gemini-embedding-2',
    ]);
    const harassment = GEMINI_SAFETY_SETTINGS.find((s) => s.category === 'harassment');
    expect(harassment?.threshold).toBe('block_only_high');
    expect(TIME_TOOL_DECLARATIONS.map((t) => t.name)).toEqual([
      'set_timezone',
      'get_current_datetime',
      'get_message_timestamp',
    ]);
  });

  it('enforces 1,000/day quota with zero-cron 00:00 UTC day key flip', async () => {
    const flushed: UsageDelta[] = [];
    const quotaRepo: IQuotaRepository = {
      getDailyUsage: vi.fn().mockResolvedValue(null),
      getMonthlySpendUsd: vi.fn().mockResolvedValue(0),
      bulkIncrementUsage: vi.fn().mockResolvedValue(undefined),
    };
    const flusher: IUsageFlusher = {
      enqueue: (d) => flushed.push(d),
      flush: vi.fn().mockResolvedValue(undefined),
      start: vi.fn(),
      stop: vi.fn().mockResolvedValue(undefined),
    };

    const quota = new DailyQuotaService(quotaRepo, flusher);
    const day1 = new Date('2026-11-29T23:59:30.000Z');
    const day2 = new Date('2026-11-30T00:00:05.000Z');

    expect(getUtcDateKey(day1)).toBe('2026-11-29');
    expect(getUtcDateKey(day2)).toBe('2026-11-30');
    expect(formatUtcResetCountdown(day1)).toBe('1m');

    for (let i = 0; i < LIMITS.QUOTA.USER_DAILY_MESSAGES; i++) {
      const r = await quota.checkAndConsume('u1', null, 1000, day1);
      expect(r.allowed).toBe(true);
    }

    const blocked = await quota.checkAndConsume('u1', null, 1000, day1);
    expect(blocked.allowed).toBe(false);
    expect(blocked.exceededScope).toBe('user');
    expect(blocked.shouldNotify).toBe(true);

    // Second rejection within 60s cooldown suppresses duplicate notice
    const blockedAgain = await quota.checkAndConsume('u1', null, 1000, day1);
    expect(blockedAgain.allowed).toBe(false);
    expect(blockedAgain.shouldNotify).toBe(false);

    // At 00:00 UTC next day, quota resets automatically
    const nextDay = await quota.checkAndConsume('u1', null, 1000, day2);
    expect(nextDay.allowed).toBe(true);
    expect(nextDay.userUsed).toBe(1);
  });

  it('enforces Owner-Server multimodal gate and Agentic Video >= 5 min routing', async () => {
    const gate = new GuildCapabilityGate('owner-guild');
    expect(gate.evaluate('owner-guild').allowMedia).toBe(true);
    expect(gate.evaluate('other-guild').allowMedia).toBe(false);
    expect(gate.evaluate(null).allowMedia).toBe(false);

    const filesPort: IFilesPort = {
      uploadFromUrl: vi.fn().mockResolvedValue({
        uri: 'files/vid-1',
        name: 'files/vid-1',
        mimeType: 'video/mp4',
        sizeBytes: 20 * 1024 * 1024,
        state: 'ACTIVE',
      }),
      getFile: vi.fn(),
      deleteFile: vi.fn(),
      sweepCache: () => 0,
      clearCache: vi.fn(),
      getCacheSize: () => 0,
    };

    const router = new MediaRouterService('owner-guild', filesPort);

    // Non-owner server gets strictly 0 media parts
    const nonOwnerMsg = makeNormalizedMessage({
      guildId: 'other-guild',
      isOwnerGuild: false,
      media: [
        {
          kind: 'image',
          url: 'https://cdn.example/a.png',
          mimeType: 'image/png',
          fileName: 'a.png',
          sizeBytes: 1024,
        },
      ],
    });
    const nonOwnerRes = await router.routeMedia(nonOwnerMsg);
    expect(nonOwnerRes.parts).toHaveLength(0);

    // Owner server routes >= 5 min video to agentic processing
    const ownerVideoMsg = makeNormalizedMessage({
      guildId: 'owner-guild',
      isOwnerGuild: true,
      media: [
        {
          kind: 'video',
          url: 'https://cdn.example/long.mp4',
          mimeType: 'video/mp4',
          fileName: 'long.mp4',
          sizeBytes: 20 * 1024 * 1024,
          durationSeconds: 360,
        },
      ],
    });
    const ownerRes = await router.routeMedia(ownerVideoMsg);
    expect(ownerRes.parts).toHaveLength(1);
    expect(ownerRes.parts[0]?.processingMode).toBe('agentic');
  });

  it('chains previousInteractionId inside tool loop and executes time tools', async () => {
    const userStore = new Map<string, UserSettings>();
    const userRepo: IUserRepository = {
      getById: async (id) => userStore.get(id) ?? null,
      upsert: async (id, patch) => {
        const next: UserSettings = {
          userId: id,
          schemaVersion: 1,
          timezone: patch.timezone ?? 'UTC',
          responseFormat: patch.responseFormat ?? 'text',
          continuousReply: patch.continuousReply ?? false,
          updatedAt: new Date(),
        };
        userStore.set(id, next);
        return next;
      },
    };
    const guildRepo: IGuildRepository = {
      getById: async () => null,
      upsert: async (id) => ({
        guildId: id,
        schemaVersion: 1,
        serverOverride: false,
        responseFormat: 'text',
        allowedChannels: [],
        continuousChannels: [],
        updatedAt: new Date(),
      }),
    };

    const settingsService = new EffectiveSettingsService(userRepo, guildRepo);
    const timeTools = new TimeToolsExecutor(settingsService);
    const seenCalls: LlmCreateParams[] = [];

    const mockLlm: ILlmPort = {
      createInteraction: vi.fn(),
      deleteInteraction: vi.fn(),
      async *streamInteraction(params: LlmCreateParams): AsyncIterable<LlmStreamEvent> {
        seenCalls.push(params);
        if (seenCalls.length === 1) {
          yield {
            type: 'tool_call',
            call: { id: 'c1', name: 'set_timezone', args: { timezone: 'Asia/Kolkata' } },
          };
          yield {
            type: 'completed',
            result: {
              interactionId: 'inter-1',
              text: '',
              toolCalls: [{ id: 'c1', name: 'set_timezone', args: { timezone: 'Asia/Kolkata' } }],
              citations: [],
              usage: { inputTokens: 100, cachedTokens: 0, thoughtTokens: 10, outputTokens: 20 },
            },
          };
          return;
        }
        yield { type: 'text_delta', text: 'Timezone updated to Asia/Kolkata!' };
        yield {
          type: 'completed',
          result: {
            interactionId: 'inter-2',
            text: 'Timezone updated to Asia/Kolkata!',
            toolCalls: [],
            citations: [],
            usage: { inputTokens: 120, cachedTokens: 80, thoughtTokens: 5, outputTokens: 15 },
          },
        };
      },
    };

    const handle: StreamReplyHandle = {
      update: vi.fn().mockResolvedValue(undefined),
      finalize: vi.fn().mockResolvedValue(undefined),
      fail: vi.fn().mockResolvedValue(undefined),
      stopTyping: vi.fn(),
    };

    const loop = new ToolLoopOrchestrator(mockLlm, timeTools);
    const res = await loop.run({
      systemInstruction: 'sys',
      initialInput: [{ role: 'user', parts: [{ type: 'text', text: 'set tz to Asia/Kolkata' }] }],
      thinkingLevel: 'low',
      enableUrlContext: false,
      enableGoogleSearch: false,
      streamHandle: handle,
      toolContext: {
        userId: 'u-tz',
        timezone: 'UTC',
        currentMessage: makeNormalizedMessage({ authorId: 'u-tz' }),
        recentMessages: [],
      },
    });

    expect(seenCalls).toHaveLength(2);
    expect(seenCalls[1]?.previousInteractionId).toBe('inter-1');
    expect(seenCalls[1]?.tools).toEqual(seenCalls[0]?.tools);
    expect(seenCalls[1]?.safetySettings).toEqual(GEMINI_SAFETY_SETTINGS);
    expect(res.finalText).toBe('Timezone updated to Asia/Kolkata!');
    expect((await settingsService.getUserSettings('u-tz')).timezone).toBe('Asia/Kolkata');
  });

  it('runs MemoryWatchdogJob thresholds (400 warn / 450 critical / 360 recover) and webhook HMAC', () => {
    let rss = 300;
    let paused = false;
    const flushNonEssential = vi.fn();
    const flushAll = vi.fn();
    const fakeClient = {
      user: { id: 'bot-1' },
      channels: { cache: new Map() },
      guilds: { cache: new Map() },
      users: { cache: { sweep: () => 0 } },
    } as unknown as import('discord.js').Client;

    const watchdog = new MemoryWatchdogJob({
      discordClient: fakeClient,
      ownerGuildId: 'owner-guild',
      flushNonEssentialCaches: flushNonEssential,
      flushAllOptionalCaches: flushAll,
      onMediaUploadsPausedChange: (p) => {
        paused = p;
      },
      getRssMb: () => rss,
    });

    expect(watchdog.checkOnce().state).toBe('normal');
    rss = 415;
    expect(watchdog.checkOnce().state).toBe('warn');
    expect(flushNonEssential).toHaveBeenCalledTimes(1);

    rss = 460;
    expect(watchdog.checkOnce().state).toBe('critical');
    expect(paused).toBe(true);
    expect(flushAll).toHaveBeenCalledTimes(1);

    rss = 340;
    expect(watchdog.checkOnce().state).toBe('normal');
    expect(paused).toBe(false);

    // Webhook HMAC verification
    const secret = 'super-secret';
    const ts = '1732800000';
    const body = Buffer.from('{"interactionId":"i-1","status":"completed"}');
    const validHex = createHmac('sha256', secret).update(ts).update('.').update(body).digest('hex');
    expect(verifyWebhookHmac(secret, ts, body, validHex)).toBe(true);
    expect(verifyWebhookHmac(secret, ts, body, '0'.repeat(64))).toBe(false);
  });

  it('chunks long Discord text safely while preserving code fences and runs full orchestrator', async () => {
    const longCode = `\`\`\`ts\n${'const x = 1;\n'.repeat(250)}\`\`\``;
    const chunks = chunkDiscordText(longCode, 2000);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(2000);
    }

    const convStore: ConversationMessage[] = [];
    const convRepo: IConversationRepository = {
      getRecent: async () => convStore.slice(-10),
      append: async (_k, msgs) => {
        convStore.push(...msgs);
      },
      clear: async () => {
        convStore.length = 0;
      },
      clearByPrefix: async () => 0,
    };
    const userRepo: IUserRepository = {
      getById: async () => null,
      upsert: async (id) => ({
        userId: id,
        schemaVersion: 1,
        timezone: 'UTC',
        responseFormat: 'text',
        continuousReply: false,
        updatedAt: new Date(),
      }),
    };
    const guildRepo: IGuildRepository = {
      getById: async () => null,
      upsert: async (id): Promise<GuildSettings> => ({
        guildId: id,
        schemaVersion: 1,
        serverOverride: false,
        responseFormat: 'text',
        allowedChannels: [],
        continuousChannels: [],
        updatedAt: new Date(),
      }),
    };
    const quotaRepo: IQuotaRepository = {
      getDailyUsage: async () => null,
      getMonthlySpendUsd: async () => 0,
      bulkIncrementUsage: async () => undefined,
    };
    const flusher: IUsageFlusher = {
      enqueue: vi.fn(),
      flush: vi.fn().mockResolvedValue(undefined),
      start: vi.fn(),
      stop: vi.fn().mockResolvedValue(undefined),
    };
    const idemp: IIdempotencyRepository = {
      tryAcquire: async () => true,
      sweepCache: () => 0,
      clearCache: vi.fn(),
      getCacheSize: () => 0,
    };

    const finalized: string[] = [];
    const transport: ITransportPort = {
      sendNotice: vi.fn().mockResolvedValue(undefined),
      startStreamReply: async () => ({
        update: vi.fn().mockResolvedValue(undefined),
        finalize: async (txt) => {
          finalized.push(txt);
        },
        fail: vi.fn().mockResolvedValue(undefined),
        stopTyping: vi.fn(),
      }),
    };

    const settingsService = new EffectiveSettingsService(userRepo, guildRepo);
    const mockLlm: ILlmPort = {
      createInteraction: vi.fn(),
      deleteInteraction: vi.fn(),
      async *streamInteraction(): AsyncIterable<LlmStreamEvent> {
        yield { type: 'text_delta', text: 'Hello from Yunimi!' };
        yield {
          type: 'completed',
          result: {
            interactionId: 'inter-ok',
            text: 'Hello from Yunimi!',
            toolCalls: [],
            citations: [],
            usage: { inputTokens: 50, cachedTokens: 0, thoughtTokens: 5, outputTokens: 10 },
          },
        };
      },
    };

    const orchestrator = new MessageOrchestrator({
      systemPrompt: 'You are Yunimi.',
      ownerGuildId: 'owner-guild',
      enableGoogleSearch: false,
      enableFileSearch: false,
      idempotencyRepo: idemp,
      conversationRepo: convRepo,
      settingsService,
      quotaService: new DailyQuotaService(quotaRepo, flusher),
      rateLimiter: new RateLimiterService(),
      budgetGuard: new BudgetGuardService(flusher, quotaRepo, 10),
      mediaRouter: new MediaRouterService('owner-guild', {
        uploadFromUrl: vi.fn(),
        getFile: vi.fn(),
        deleteFile: vi.fn(),
        sweepCache: () => 0,
        clearCache: vi.fn(),
        getCacheSize: () => 0,
      }),
      triageService: new TriageService({
        triage: async () => ({
          isSevereViolation: false,
          isPromptInjection: false,
          thinkingLevel: 'low',
          needsUrlContext: false,
          needsGoogleSearch: false,
          decisionTokens: 12,
        }),
      }),
      promptAssembler: new PromptAssembler(),
      toolLoop: new ToolLoopOrchestrator(mockLlm, new TimeToolsExecutor(settingsService)),
      transport,
    });

    await orchestrator.handleMessage(makeNormalizedMessage());
    expect(finalized).toEqual(['Hello from Yunimi!']);
    expect(convStore).toHaveLength(2);

    // UserQueueService depth cap check
    const queue = new UserQueueService(async () => undefined, 5, 50);
    for (let i = 0; i < 5; i++) {
      expect(queue.enqueue(makeNormalizedMessage({ messageId: `m-${i}` })).accepted).toBe(true);
    }
    expect(queue.enqueue(makeNormalizedMessage({ messageId: 'm-6' })).accepted).toBe(false);
    queue.sweepStuckQueues(0);
  });
});
