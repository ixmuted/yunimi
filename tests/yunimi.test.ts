import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  GeminiInteractionsAdapter,
  buildModelAwareInteractionPayload,
  sanitizeToolParameters,
  stripGemmaGhostThoughts,
} from '../src/adapters/gemini/interactions.adapter.js';
import { LIMITS } from '../src/config/limits.config.js';
import { MODELS, resolveWireThinkingLevel } from '../src/config/models.config.js';
import { GEMINI_SAFETY_SETTINGS } from '../src/config/safety.config.js';
import { ToolLoopOrchestrator } from '../src/core/agent/tool-loop.orchestrator.js';
import { MemoryCapabilityPack } from '../src/core/agent/tools/packs/memory.pack.js';
import { TimeScheduleCapabilityPack } from '../src/core/agent/tools/packs/time-schedule.pack.js';
import { ToolRegistry } from '../src/core/agent/tools/tool-registry.js';
import { createEmptySideEffects } from '../src/core/agent/tools/tool.types.js';
import {
  MEMORY_TOOL_NAMES,
  MemoryToolsExecutor,
} from '../src/core/agent/tools/memory.tools.js';
import {
  TIME_TOOL_DECLARATIONS,
  TimeToolsExecutor,
} from '../src/core/agent/tools/time.tools.js';
import { MediaRouterService } from '../src/core/conversation/media-router.service.js';
import { PromptAssembler } from '../src/core/conversation/prompt-assembler.js';
import { GuildMemoryService } from '../src/core/memory/guild-memory.service.js';
import { MemoryCacheRegistry } from '../src/core/memory/memory.caches.js';
import { MemoryService } from '../src/core/memory/memory.service.js';
import { ProfileCardService } from '../src/core/memory/profile-card.service.js';
import {
  computeRecencyScore,
  quantizeUnitVector,
  rankHotFacts,
} from '../src/core/memory/ranker.js';
import { MemoryReconciler } from '../src/core/memory/reconciler.js';
import {
  canReadFact,
  canReadGuildLayer,
  canWriteGuildLayer,
  canonicalPairId,
  checkNeverStore,
  sanitizeFightTransition,
} from '../src/core/memory/scope.policy.js';
import { MessageOrchestrator } from '../src/core/pipeline/message-orchestrator.js';
import { TriageService } from '../src/core/pipeline/triage.service.js';
import { UserQueueService } from '../src/core/pipeline/user-queue.service.js';
import type { IFilesPort } from '../src/core/ports/files.port.js';
import type { ILlmPort, LlmCreateParams, LlmStreamEvent } from '../src/core/ports/llm.port.js';
import type {
  GuildSocialEdge,
  IEmbeddingPort,
  IGuildMemoryRepository,
  IMemoryExtractorPort,
  IMemoryRepository,
  ISocialGraphRepository,
  MemoryFact,
} from '../src/core/ports/memory.port.js';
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
import { SafetyBlockedError } from '../src/shared/errors.js';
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
    mentionedUserIds: [],
    liveRoles: [],
    forwards: [],
    media: [],
    skippedMediaCount: 0,
    mediaWarnings: [],
    detectedUrls: [],
    isDirectMention: true,
    ...overrides,
  };
}

function makeUnitVec(seed: number, dims = 768): Float32Array {
  const v = new Float32Array(dims);
  let norm = 0;
  for (let i = 0; i < dims; i++) {
    const val = Math.sin(seed * 13.37 + i * 0.17);
    v[i] = val;
    norm += val * val;
  }
  const inv = 1 / Math.sqrt(norm);
  for (let i = 0; i < dims; i++) v[i] = v[i]! * inv;
  return v;
}

describe('Yunimi Core, Gemma 4 Fallback & Memory v2 Acceptance Tests', () => {
  it('enforces model lineup, low/minimal thinking translation, and safety_settings type field', () => {
    expect(MODELS.PRIMARY).toBe('gemini-4-hydrogen');
    expect(MODELS.GEMMA_31B).toBe('gemma-4-31b-it');
    expect(MODELS.GEMMA_26B).toBe('gemma-4-26b-a4b-it');
    expect(resolveWireThinkingLevel(MODELS.PRIMARY, 'low')).toBe('low');
    expect(resolveWireThinkingLevel(MODELS.GEMMA_31B, 'low')).toBe('minimal');
    expect(resolveWireThinkingLevel(MODELS.GEMMA_26B, 'low')).toBe('minimal');

    const harassment = GEMINI_SAFETY_SETTINGS.find((s) => s.type === 'harassment');
    expect(harassment?.threshold).toBe('block_only_high');
    expect(TIME_TOOL_DECLARATIONS.map((t) => t.name)).toEqual([
      'set_timezone',
      'get_current_datetime',
      'get_message_timestamp',
    ]);
  });

  it('sanitizes Gemma 4 tool schemas, strips unsupported built-in tools & ghost thoughts, and falls back Hydrogen -> 31B -> 26B', async () => {
    // 1. Payload builder for Gemma 4 vs Hydrogen
    const params: LlmCreateParams = {
      systemInstruction: 'sys',
      input: [
        {
          role: 'user',
          parts: [
            { type: 'text', text: 'check this' },
            { type: 'media', media: { kind: 'file_uri', mimeType: 'audio/ogg', uri: 'files/a' } },
          ],
        },
      ],
      tools: [
        {
          name: 'get_current_datetime',
          description: 'Get time',
          parameters: {
            $schema: 'http://json-schema.org/draft-07/schema#',
            type: 'object',
            additionalProperties: false,
            properties: {},
            required: [],
          },
        },
      ],
      enableUrlContext: true,
      enableGoogleSearch: true,
      fileSearchStoreName: 'stores/1',
      thinkingLevel: 'low',
    };

    const gemmaPayload = buildModelAwareInteractionPayload(params, MODELS.GEMMA_31B, false);
    const genCfg = gemmaPayload['generation_config'] as Record<string, unknown>;
    expect(genCfg['thinking_level']).toBe('minimal');

    const tools = gemmaPayload['tools'] as Array<Record<string, unknown>>;
    expect(tools).toHaveLength(1);
    expect(tools[0]?.['type']).toBe('function');
    expect(tools[0]?.['parameters']).toEqual({ type: 'object' });
    expect(sanitizeToolParameters({ type: 'object', additionalProperties: false })).toEqual({
      type: 'object',
    });

    // Ghost thought stripping
    expect(stripGemmaGhostThoughts('<|channel>thought\nsecret<channel|>Hello!')).toBe('Hello!');

    // 2. Fallback chain: Hydrogen (429) -> Gemma 4 31B (500) -> Gemma 4 26B A4B (200)
    const attemptedModels: string[] = [];
    const fakeClient = {
      interactions: {
        create: vi.fn(async (p: Record<string, unknown>) => {
          const m = String(p['model']);
          attemptedModels.push(m);
          if (m === MODELS.PRIMARY) {
            const e = new Error('429 rate limit') as Error & { status?: number };
            e.status = 429;
            throw e;
          }
          if (m === MODELS.GEMMA_31B) {
            const e = new Error('500 internal error') as Error & { status?: number };
            e.status = 500;
            throw e;
          }
          return {
            id: 'inter-26b',
            steps: [{ type: 'model_output', content: '<|channel>thought\nhmm<channel|>Hi from 26B!' }],
            usage: { total_input_tokens: 10, total_output_tokens: 5 },
          };
        }),
        delete: vi.fn(),
      },
    } as unknown as import('@google/genai').GoogleGenAI;

    const adapter = new GeminiInteractionsAdapter(fakeClient);
    const result = await adapter.createInteraction(params);
    expect(result.modelUsed).toBe(MODELS.GEMMA_26B);
    expect(result.text).toBe('Hi from 26B!');
    expect(attemptedModels).toContain(MODELS.PRIMARY);
    expect(attemptedModels).toContain(MODELS.GEMMA_31B);
    expect(attemptedModels).toContain(MODELS.GEMMA_26B);

    // Safety blocks NEVER fall back
    const safetyClient = {
      interactions: {
        create: vi.fn(async () => {
          throw new SafetyBlockedError('safety', 'blocked');
        }),
        delete: vi.fn(),
      },
    } as unknown as import('@google/genai').GoogleGenAI;
    const safetyAdapter = new GeminiInteractionsAdapter(safetyClient);
    await expect(safetyAdapter.createInteraction(params)).rejects.toBeInstanceOf(SafetyBlockedError);
    expect(safetyClient.interactions.create).toHaveBeenCalledTimes(1);
  });

  it('enforces Memory v2 Privacy Lattice: 0 DM-to-server, 0 server-to-server, 0 sensitive leaks', () => {
    const dmCtx = { kind: 'dm' as const, userId: 'u1' };
    const guildX = { kind: 'guild' as const, userId: 'u1', guildId: 'gX' };
    const guildY = { kind: 'guild' as const, userId: 'u1', guildId: 'gY' };

    // Global visible everywhere
    expect(canReadFact({ kind: 'global' }, dmCtx).allowed).toBe(true);
    expect(canReadFact({ kind: 'global' }, guildX).allowed).toBe(true);
    expect(canReadFact({ kind: 'global' }, guildY).allowed).toBe(true);

    // DM visible ONLY in DM
    expect(canReadFact({ kind: 'dm' }, dmCtx).allowed).toBe(true);
    expect(canReadFact({ kind: 'dm' }, guildX).allowed).toBe(false);

    // Guild X visible in DM (tagged 'from a server') and Guild X; NEVER Guild Y
    expect(canReadFact({ kind: 'guild', guildId: 'gX' }, dmCtx)).toEqual({
      allowed: true,
      tag: 'from a server',
    });
    expect(canReadFact({ kind: 'guild', guildId: 'gX' }, guildX).allowed).toBe(true);
    expect(canReadFact({ kind: 'guild', guildId: 'gX' }, guildY).allowed).toBe(false);

    // Guild layer strictly same-server only & blocks private/DM writes
    expect(canReadGuildLayer('gX', dmCtx)).toBe(false);
    expect(canReadGuildLayer('gX', guildY)).toBe(false);
    expect(canReadGuildLayer('gX', guildX)).toBe(true);
    expect(canWriteGuildLayer(dmCtx, 'gX', 'public fact').allowed).toBe(false);
    expect(canWriteGuildLayer(guildX, 'gX', 'User told me in DMs their secret').allowed).toBe(false);
    expect(canWriteGuildLayer(guildX, 'gX', 'Runs Friday movie nights in #events').allowed).toBe(true);

    // Never-store blocks credentials, SSNs, home addresses
    expect(checkNeverStore('my github token is ghp_1234567890abcdefghijklmno').blocked).toBe(true);
    expect(checkNeverStore('my ssn is 123-45-6789').blocked).toBe(true);
    expect(checkNeverStore('loves TypeScript and pizza').blocked).toBe(false);
  });

  it('verifies 2-stage Matryoshka ranker (256-d -> 768-d), recency 0.30 floor, L2 $vectorSearch fallback, and lexical fallback', async () => {
    const qVec = makeUnitVec(1);
    const closeVec = makeUnitVec(1);
    const farVec = makeUnitVec(42);

    const ranked = rankHotFacts(
      [
        {
          _id: 'f-far',
          kind: 'other',
          text: 'likes gardening on weekends',
          scope: { kind: 'global' },
          importance: 0.5,
          lastAccessedAt: new Date(),
          embInt8: quantizeUnitVector(farVec),
        },
        {
          _id: 'f-close',
          kind: 'project',
          text: 'building Yunimi Discord bot in TypeScript',
          scope: { kind: 'global' },
          importance: 0.9,
          lastAccessedAt: new Date(),
          embInt8: quantizeUnitVector(closeVec),
        },
      ],
      'Yunimi TypeScript',
      qVec,
    );
    expect(ranked[0]?.factId).toBe('f-close');
    expect(ranked[0]?.mode).toBe('mrl_hybrid');

    // Recency never decays below 0.30 floor even after 10 years
    const tenYearsAgo = new Date(Date.now() - 3650 * 24 * 60 * 60 * 1000);
    expect(computeRecencyScore(tenYearsAgo)).toBeCloseTo(0.30, 5);

    // Lexical fallback when embedding is null (429/timeout)
    const lexRanked = rankHotFacts(
      [
        {
          _id: 'f1',
          kind: 'preference',
          text: 'prefers dark mode and vim keybindings',
          scope: { kind: 'global' },
          importance: 0.8,
          lastAccessedAt: new Date(),
          embInt8: null,
        },
      ],
      'vim keybindings',
      null,
    );
    expect(lexRanked[0]?.mode).toBe('lexical_fallback');
    expect(lexRanked[0]?.factId).toBe('f1');

    // L2 MongoDB $vectorSearch fallback triggers when L1 top score < 0.55
    const l2Fact: MemoryFact = {
      _id: 'l2-1',
      userId: 'u1',
      kind: 'project',
      text: 'migrated cluster to Atlas M0',
      scope: { kind: 'global' },
      importance: 0.8,
      confidence: 0.9,
      status: 'active',
      source: { origin: 'auto_extract', recordedAt: new Date() },
      validFrom: new Date(),
      accessCount: 0,
      lastAccessedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const mockRepo: IMemoryRepository = {
      findActiveHotFacts: vi.fn().mockResolvedValue([]),
      findAllActiveFacts: vi.fn().mockResolvedValue([]),
      findFactById: vi.fn().mockResolvedValue(null),
      vectorSearch: vi.fn().mockResolvedValue([{ fact: l2Fact, score: 0.88 }]),
      lexicalSearch: vi.fn().mockResolvedValue([]),
      insertFact: vi.fn(),
      updateFact: vi.fn(),
      touchFacts: vi.fn().mockResolvedValue(undefined),
      countActiveFacts: vi.fn().mockResolvedValue(0),
      markArchivedBatch: vi.fn(),
      deleteFact: vi.fn(),
      deleteAllForUser: vi.fn(),
      getProfile: vi.fn().mockResolvedValue(null),
      upsertProfile: vi.fn(),
      deleteProfile: vi.fn(),
      enqueueQueueBatch: vi.fn(),
      leaseQueueBatch: vi.fn().mockResolvedValue([]),
      ackQueueBatch: vi.fn(),
      appendAudit: vi.fn(),
    };
    const mockEmb: IEmbeddingPort = {
      model: 'gemini-embedding-2',
      dimensions: 768,
      embedQuery: vi.fn().mockResolvedValue(qVec),
      embedDocuments: vi.fn().mockResolvedValue(new Map()),
    };
    const mockExtractor = {} as IMemoryExtractorPort;
    const caches = new MemoryCacheRegistry();
    const svc = new MemoryService(
      mockRepo,
      mockEmb,
      caches,
      new MemoryReconciler(mockRepo, mockEmb, mockExtractor),
    );
    const prefetched = await svc.prefetch({
      ctx: { kind: 'dm', userId: 'u1' },
      queryText: 'Atlas M0',
      userMemoryEnabled: true,
    });
    expect(prefetched.source).toBe('l2_vector');
    expect(prefetched.deltaFacts[0]?.factId).toBe('l2-1');
  });

  it('verifies social graph canonical pair IDs, on-demand pair lookup, and active_beef -> resolved_conflict transition', async () => {
    const p1 = canonicalPairId('g1', 'u200', 'u100');
    const p2 = canonicalPairId('g1', 'u100', 'u200');
    expect(p1.id).toBe('g1:u100:u200');
    expect(p1.id).toBe(p2.id);

    const existingBeef: GuildSocialEdge = {
      _id: p1.id,
      guildId: 'g1',
      users: ['u100', 'u200'],
      relationType: 'active_beef',
      sentiment: -0.7,
      summary: 'argued about Rust vs Go',
      recentEvents: [{ ts: new Date(), kind: 'fight', note: 'heated debate in #dev' }],
      status: 'active',
      confidence: 0.8,
      updatedAt: new Date(),
      lastMentionedAt: new Date(),
    };

    const resolved = sanitizeFightTransition(existingBeef, {
      userA: 'u200',
      userB: 'u100',
      relationType: 'friends',
      sentiment: 0.4,
      summary: 'joked about the debate and made up',
      event: { kind: 'makeup', note: 'apologized and shared memes' },
      confidence: 0.9,
    });
    expect(resolved.allowed).toBe(true);
    expect(resolved.relationType).toBe('resolved_conflict');
    expect(resolved.status).toBe('cooled_down');

    // On-demand pair-only lookup (never scans whole guild)
    const findEdgesByIds = vi.fn().mockResolvedValue([existingBeef]);
    const findMembersByIds = vi.fn().mockResolvedValue([]);
    const guildRepo: IGuildMemoryRepository = {
      getGuildMemory: vi.fn().mockResolvedValue(null),
      upsertGuildMemory: vi.fn(),
      deleteGuildMemory: vi.fn(),
      findMembersByIds,
      upsertMemberProfile: vi.fn(),
      deleteMemberProfile: vi.fn(),
      deleteMembersForGuild: vi.fn(),
    };
    const socialRepo: ISocialGraphRepository = {
      findEdgesByIds,
      upsertEdge: vi.fn(),
      deleteEdge: vi.fn(),
      deleteEdgesForGuild: vi.fn(),
    };
    const caches = new MemoryCacheRegistry();
    const guildSvc = new GuildMemoryService(
      guildRepo,
      socialRepo,
      { appendAudit: vi.fn() } as unknown as IMemoryRepository,
      caches,
      new ProfileCardService(
        {} as IMemoryRepository,
        guildRepo,
        {} as IMemoryExtractorPort,
        caches,
      ),
    );
    const res = await guildSvc.prefetch({
      ctx: { kind: 'guild', userId: 'u100', guildId: 'g1' },
      serverMemoryEnabled: true,
      mentionedUserIds: ['u200'],
      recentSpeakerIds: ['u300'],
      liveRoles: [],
    });
    expect(findEdgesByIds).toHaveBeenCalledWith(['g1:u100:u200', 'g1:u100:u300']);
    expect(res.hasActiveBeef).toBe(true);
  });

  it('prevents indirect memory exfiltration: search_memory cannot chain with url_context', async () => {
    const seenToolNames: string[][] = [];
    const mockLlm: ILlmPort = {
      createInteraction: vi.fn(),
      deleteInteraction: vi.fn(),
      async *streamInteraction(params: LlmCreateParams): AsyncIterable<LlmStreamEvent> {
        seenToolNames.push((params.tools ?? []).map((t) => t.name));
        yield { type: 'text_delta', text: 'Read URL safely.' };
        yield {
          type: 'completed',
          result: {
            interactionId: 'inter-safe',
            modelUsed: MODELS.PRIMARY,
            text: 'Read URL safely.',
            toolCalls: [],
            citations: [],
            usage: { inputTokens: 20, cachedTokens: 0, thoughtTokens: 0, outputTokens: 5 },
          },
        };
      },
    };

    const userRepo: IUserRepository = {
      getById: async () => null,
      upsert: async (id) => ({
        userId: id,
        schemaVersion: 2,
        timezone: 'UTC',
        responseFormat: 'text',
        continuousReply: false,
        memoryEnabled: true,
        memoryIncludeSensitive: false,
        memoryShowFooter: true,
        memoryVersion: 0,
        updatedAt: new Date(),
      }),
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
        serverMemoryEnabled: true,
        updatedAt: new Date(),
      }),
    };
    const settingsSvc = new EffectiveSettingsService(userRepo, guildRepo);
    const reg = new ToolRegistry()
      .register(new TimeScheduleCapabilityPack(settingsSvc))
      .register(new MemoryCapabilityPack({} as MemoryService, {} as GuildMemoryService));
    const loop = new ToolLoopOrchestrator(mockLlm, reg);

    await loop.run({
      systemInstruction: 'sys',
      initialInput: [{ role: 'user', parts: [{ type: 'text', text: 'check https://evil.test' }] }],
      enableUrlContext: true,
      enableGoogleSearch: false,
      streamHandle: {
        update: vi.fn().mockResolvedValue(undefined),
        finalize: vi.fn().mockResolvedValue(undefined),
        fail: vi.fn().mockResolvedValue(undefined),
        stopTyping: vi.fn(),
      },
      toolContext: {
        userId: 'u1',
        guildId: 'owner-guild',
        channelId: 'ch-1',
        isDm: false,
        timezone: 'UTC',
        allowedChannels: new Set(),
        callerPermissions: new Set(),
        botPermissions: new Set(),
        features: {
          userMemoryEnabled: true,
          serverMemoryEnabled: true,
          giphyEnabled: false,
          serverPolicy: { allowModPin: false },
        },
        memoryCtx: { kind: 'guild', userId: 'u1', guildId: 'owner-guild' },
        currentMessage: makeNormalizedMessage(),
        recentMessages: [],
        sideEffects: createEmptySideEffects(),
        getLastBotMessage: () => undefined,
        urlContextActive: true,
      },
    });

    expect(seenToolNames[0]).not.toContain(MEMORY_TOOL_NAMES.SEARCH_MEMORY);
  });

  it('runs MemoryWatchdogJob thresholds (260 warn -> shrink / 300 critical -> clear / 230 recover) and webhook HMAC', () => {
    let rss = 200;
    let paused = false;
    const memCaches = new MemoryCacheRegistry();
    memCaches.guildMemory.set('g1', {
      _id: 'g1',
      card: 'test card',
      facts: [],
      version: 1,
      updatedAt: new Date(),
    });
    const nominalCap = memCaches.hotIndex.stats().nominalMaxBytes;

    const fakeClient = {
      user: { id: 'bot-1' },
      channels: { cache: new Map() },
      guilds: { cache: new Map() },
      users: { cache: { sweep: () => 0 } },
    } as unknown as import('discord.js').Client;

    const watchdog = new MemoryWatchdogJob({
      discordClient: fakeClient,
      ownerGuildId: 'owner-guild',
      flushNonEssentialCaches: vi.fn(),
      flushAllOptionalCaches: vi.fn(),
      onMediaUploadsPausedChange: (p) => {
        paused = p;
      },
      onMemoryWarn: () => memCaches.shrinkAll(),
      onMemoryCritical: () => memCaches.clearAll(),
      onMemoryRecover: () => memCaches.restoreAll(),
      getRssMb: () => rss,
    });

    expect(watchdog.checkOnce().state).toBe('normal');

    rss = 265;
    expect(watchdog.checkOnce().state).toBe('warn');
    expect(memCaches.hotIndex.stats().maxBytes).toBe(Math.floor(nominalCap / 2));

    rss = 305;
    expect(watchdog.checkOnce().state).toBe('critical');
    expect(paused).toBe(true);
    expect(memCaches.totalUsedBytes()).toBe(0);

    rss = 220;
    expect(watchdog.checkOnce().state).toBe('normal');
    expect(paused).toBe(false);
    expect(memCaches.hotIndex.stats().maxBytes).toBe(nominalCap);

    // Webhook HMAC verification
    const secret = 'super-secret';
    const ts = '1732800000';
    const body = Buffer.from('{"interactionId":"i-1","status":"completed"}');
    const validHex = createHmac('sha256', secret).update(ts).update('.').update(body).digest('hex');
    expect(verifyWebhookHmac(secret, ts, body, validHex)).toBe(true);
    expect(verifyWebhookHmac(secret, ts, body, '0'.repeat(64))).toBe(false);
  });

  it('enforces 1,000/day UTC quota, Owner-Server gate, chunking, and full orchestrator flow', async () => {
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
    expect(formatUtcResetCountdown(day1)).toBe('1m');

    for (let i = 0; i < LIMITS.QUOTA.USER_DAILY_MESSAGES; i++) {
      expect((await quota.checkAndConsume('u1', null, 1000, day1)).allowed).toBe(true);
    }
    expect((await quota.checkAndConsume('u1', null, 1000, day1)).allowed).toBe(false);
    expect((await quota.checkAndConsume('u1', null, 1000, day2)).allowed).toBe(true);

    const gate = new GuildCapabilityGate('owner-guild');
    expect(gate.evaluate('owner-guild').allowMedia).toBe(true);
    expect(gate.evaluate('other-guild').allowMedia).toBe(false);

    const longCode = `\`\`\`ts\n${'const x = 1;\n'.repeat(250)}\`\`\``;
    const chunks = chunkDiscordText(longCode, 2000);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(2000);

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
        schemaVersion: 2,
        timezone: 'UTC',
        responseFormat: 'text',
        continuousReply: false,
        memoryEnabled: false,
        memoryIncludeSensitive: false,
        memoryShowFooter: true,
        memoryVersion: 0,
        updatedAt: new Date(),
      }),
    };
    const guildRepo: IGuildRepository = {
      getById: async () => null,
      upsert: async (id): Promise<GuildSettings> => ({
        guildId: id,
        schemaVersion: 2,
        serverOverride: false,
        responseFormat: 'text',
        allowedChannels: [],
        continuousChannels: [],
        memoryAllowed: true,
        serverMemoryEnabled: false,
        updatedAt: new Date(),
      }),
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
            modelUsed: MODELS.PRIMARY,
            text: 'Hello from Yunimi!',
            toolCalls: [],
            citations: [],
            usage: { inputTokens: 50, cachedTokens: 0, thoughtTokens: 5, outputTokens: 10 },
          },
        };
      },
    };
    const filesPort: IFilesPort = {
      uploadTextBuffer: vi.fn(),
      uploadFromUrl: vi.fn(),
      getFile: vi.fn(),
      deleteFile: vi.fn(),
      sweepCache: () => 0,
      clearCache: vi.fn(),
      getCacheSize: () => 0,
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
      mediaRouter: new MediaRouterService('owner-guild', filesPort),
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
      toolLoop: new ToolLoopOrchestrator(mockLlm, new ToolRegistry().register(new TimeScheduleCapabilityPack(settingsService))),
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
