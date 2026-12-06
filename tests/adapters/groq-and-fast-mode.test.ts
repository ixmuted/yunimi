import { describe, expect, it, vi } from 'vitest';
import { GroqAdapter, GroqExhaustedError } from '../../src/adapters/groq/groq.adapter.js';
import {
  formatUserIdentity,
  resolveOutgoingUserMentions,
} from '../../src/transport/discord/ingestion/mention.resolver.js';
import { MODELS } from '../../src/config/models.config.js';
import {
  GEMINI_SAFETY_SETTINGS,
  OWNER_GUILD_SAFETY_SETTINGS,
  getSafetySettings,
} from '../../src/config/safety.config.js';
import { ToolLoopOrchestrator } from '../../src/core/agent/tool-loop.orchestrator.js';
import { ToolRegistry } from '../../src/core/agent/tools/tool-registry.js';
import { MediaRouterService } from '../../src/core/conversation/media-router.service.js';
import { PromptAssembler } from '../../src/core/conversation/prompt-assembler.js';
import { MessageOrchestrator } from '../../src/core/pipeline/message-orchestrator.js';
import { TriageService } from '../../src/core/pipeline/triage.service.js';
import type { ILlmPort, LlmStreamEvent } from '../../src/core/ports/llm.port.js';
import type {
  ConversationMessage,
  GuildSettings,
  IConversationRepository,
  IGuildRepository,
  IIdempotencyRepository,
  IQuotaRepository,
  IUsageFlusher,
  IUserRepository,
  UserSettings,
} from '../../src/core/ports/storage.port.js';
import type { ITransportPort } from '../../src/core/ports/transport.port.js';
import { BudgetGuardService } from '../../src/core/quota/budget-guard.service.js';
import { DailyQuotaService } from '../../src/core/quota/daily-quota.service.js';
import { RateLimiterService } from '../../src/core/quota/rate-limiter.service.js';
import { EffectiveSettingsService } from '../../src/core/settings/effective-settings.service.js';
import { makeMockFiles, makeNormalizedMessage } from '../helpers/fixtures.js';

function makeSseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) {
        controller.enqueue(encoder.encode(c));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

describe('GroqAdapter, Owner Safety Overrides & Fast Mode', () => {
  it('lowers only harassment and hate_speech to off for owner guild', () => {
    const ownerSettings = getSafetySettings(true);
    const normalSettings = getSafetySettings(false);
    expect(ownerSettings).toEqual(OWNER_GUILD_SAFETY_SETTINGS);
    expect(normalSettings).toEqual(GEMINI_SAFETY_SETTINGS);

    const byType = new Map(ownerSettings.map((s) => [s.type, s.threshold]));
    expect(byType.get('harassment')).toBe('off');
    expect(byType.get('hate_speech')).toBe('off');
    expect(byType.get('sexually_explicit')).toBe('block_medium_and_above');
    expect(byType.get('dangerous_content')).toBe('block_medium_and_above');
    expect(byType.get('jailbreak')).toBe('block_medium_and_above');
  });

  it('streams SSE deltas and usage from GroqAdapter and rotates model on 429', async () => {
    const requestedModels: string[] = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { model: string };
      requestedModels.push(body.model);
      if (body.model === MODELS.GROQ_GPT_OSS_20B) {
        return new Response('rate limited', {
          status: 429,
          headers: { 'retry-after': '30' },
        });
      }
      return makeSseResponse([
        'data: {"id":"chatcmpl-1","choices":[{"delta":{"content":"shut up "}}]}\n\n',
        'data: {"id":"chatcmpl-1","choices":[{"delta":{"content":"dumbass"},"finish_reason":"stop"}],"usage":{"prompt_tokens":42,"completion_tokens":7}}\n\n',
        'data: [DONE]\n\n',
      ]);
    }) as unknown as typeof fetch;

    const adapter = new GroqAdapter({
      apiKeys: ['gsk_test_key'],
      models: [MODELS.GROQ_GPT_OSS_20B, MODELS.GROQ_GPT_OSS_120B],
      fetchImpl: fetchMock,
    });

    const deltas: string[] = [];
    let completedModel = '';
    let completedTokens = 0;

    for await (const ev of adapter.streamInteraction({
      systemInstruction: 'you are yunimi',
      input: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
      thinkingLevel: 'low',
    })) {
      if (ev.type === 'text_delta') deltas.push(ev.text);
      if (ev.type === 'completed') {
        completedModel = ev.result.modelUsed;
        completedTokens = ev.result.usage.inputTokens;
      }
    }

    expect(requestedModels).toEqual([MODELS.GROQ_GPT_OSS_20B, MODELS.GROQ_GPT_OSS_120B]);
    expect(deltas.join('')).toBe('shut up dumbass');
    expect(completedModel).toBe(MODELS.GROQ_GPT_OSS_120B);
    expect(completedTokens).toBe(42);
  });

  it('retries next Groq model when a reasoning model returns empty content', async () => {
    const requestedModels: string[] = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { model: string };
      requestedModels.push(body.model);
      if (body.model === MODELS.GROQ_GPT_OSS_20B) {
        return makeSseResponse([
          'data: {"id":"chatcmpl-empty","choices":[{"delta":{"reasoning":"thinking forever..."},"finish_reason":"length"}],"usage":{"prompt_tokens":100,"completion_tokens":1024}}\n\n',
          'data: [DONE]\n\n',
        ]);
      }
      return makeSseResponse([
        'data: {"id":"chatcmpl-ok","choices":[{"delta":{"content":"actual reply"},"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":5}}\n\n',
        'data: [DONE]\n\n',
      ]);
    }) as unknown as typeof fetch;

    const adapter = new GroqAdapter({
      apiKeys: ['gsk_test_key'],
      models: [MODELS.GROQ_GPT_OSS_20B, MODELS.GROQ_GPT_OSS_120B],
      fetchImpl: fetchMock,
    });

    const deltas: string[] = [];
    let usedModel = '';
    for await (const ev of adapter.streamInteraction({
      systemInstruction: 'you are yunimi',
      input: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
      thinkingLevel: 'low',
    })) {
      if (ev.type === 'text_delta') deltas.push(ev.text);
      if (ev.type === 'completed') usedModel = ev.result.modelUsed;
    }

    expect(requestedModels).toEqual([MODELS.GROQ_GPT_OSS_20B, MODELS.GROQ_GPT_OSS_120B]);
    expect(deltas.join('')).toBe('actual reply');
    expect(usedModel).toBe(MODELS.GROQ_GPT_OSS_120B);
  });

  it('falls back seamlessly to fallbackLlm when Groq has no keys configured', async () => {
    const fallbackLlm: ILlmPort = {
      createInteraction: vi.fn(),
      deleteInteraction: vi.fn(),
      async *streamInteraction(): AsyncIterable<LlmStreamEvent> {
        yield { type: 'text_delta', text: 'from gemma fallback' };
        yield {
          type: 'completed',
          result: {
            interactionId: 'fb-1',
            modelUsed: MODELS.GEMMA_31B,
            text: 'from gemma fallback',
            toolCalls: [],
            citations: [],
            usage: { inputTokens: 10, cachedTokens: 0, thoughtTokens: 0, outputTokens: 3 },
          },
        };
      },
    };

    const adapter = new GroqAdapter({ apiKeys: [], fallbackLlm });
    const chunks: string[] = [];
    for await (const ev of adapter.streamInteraction({
      systemInstruction: 'sys',
      input: [{ role: 'user', parts: [{ type: 'text', text: 'yo' }] }],
      thinkingLevel: 'low',
    })) {
      if (ev.type === 'text_delta') chunks.push(ev.text);
    }
    expect(chunks.join('')).toBe('from gemma fallback');
  });

  it('falls back to Gemma when every Groq chat model returns 429', async () => {
    const fetchMock = vi.fn(async () => new Response('rate limited', { status: 429 })) as unknown as typeof fetch;
    const fallbackLlm: ILlmPort = {
      createInteraction: vi.fn(),
      deleteInteraction: vi.fn(),
      async *streamInteraction(): AsyncIterable<LlmStreamEvent> {
        yield { type: 'text_delta', text: 'gemma saved the day' };
        yield {
          type: 'completed',
          result: {
            interactionId: 'fb-2',
            modelUsed: MODELS.GEMMA_31B,
            text: 'gemma saved the day',
            toolCalls: [],
            citations: [],
            usage: { inputTokens: 15, cachedTokens: 0, thoughtTokens: 0, outputTokens: 4 },
          },
        };
      },
    };

    const adapter = new GroqAdapter({
      apiKeys: ['gsk_test_key'],
      models: [MODELS.GROQ_GPT_OSS_20B, MODELS.GROQ_GPT_OSS_120B, MODELS.GROQ_QWEN_27B, MODELS.GROQ_ALLAM_7B],
      fallbackLlm,
      fetchImpl: fetchMock,
    });

    const chunks: string[] = [];
    let usedModel = '';
    for await (const ev of adapter.streamInteraction({
      systemInstruction: 'sys',
      input: [{ role: 'user', parts: [{ type: 'text', text: 'yo' }] }],
      thinkingLevel: 'low',
    })) {
      if (ev.type === 'text_delta') chunks.push(ev.text);
      if (ev.type === 'completed') usedModel = ev.result.modelUsed;
    }

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(chunks.join('')).toBe('gemma saved the day');
    expect(usedModel).toBe(MODELS.GEMMA_31B);
  });

  it('defaults fastMode to ON for user and server and lets serverOverride win in both directions', async () => {
    const users = new Map<string, UserSettings>();
    const guilds = new Map<string, GuildSettings>();
    const userRepo: IUserRepository = {
      getById: async (id) => users.get(id) ?? null,
      upsert: async (id, patch) => {
        const next: UserSettings = {
          userId: id,
          schemaVersion: 2,
          timezone: 'UTC',
          responseFormat: 'text',
          continuousReply: false,
          memoryEnabled: false,
          memoryIncludeSensitive: false,
          memoryShowFooter: true,
          memoryVersion: 0,
          fastMode: true,
          ...(users.get(id) ?? {}),
          ...patch,
          updatedAt: new Date(),
        };
        users.set(id, next);
        return next;
      },
    };
    const guildRepo: IGuildRepository = {
      getById: async (id) => guilds.get(id) ?? null,
      upsert: async (id, patch) => {
        const next: GuildSettings = {
          guildId: id,
          schemaVersion: 2,
          serverOverride: false,
          responseFormat: 'text',
          allowedChannels: [],
          continuousChannels: [],
          memoryAllowed: true,
          serverMemoryEnabled: false,
          fastMode: true,
          ...(guilds.get(id) ?? {}),
          ...patch,
          updatedAt: new Date(),
        };
        guilds.set(id, next);
        return next;
      },
    };

    const svc = new EffectiveSettingsService(userRepo, guildRepo);

    // Default: ON in DM and server
    expect((await svc.resolveEffectiveSettings('u1', null)).fastMode).toBe(true);
    expect((await svc.resolveEffectiveSettings('u1', 'g1')).fastMode).toBe(true);

    // User turns Fast Mode OFF (serverOverride is OFF) -> respects user (OFF)
    await svc.updateUserSettings('u1', { fastMode: false, memoryEnabled: true, crossContextEnabled: true });
    expect((await svc.resolveEffectiveSettings('u1', 'g1')).fastMode).toBe(false);

    // Server turns serverOverride ON with server fastMode ON -> overrides user to ON
    await svc.updateGuildSettings('g1', { serverOverride: true, fastMode: true });
    expect((await svc.resolveEffectiveSettings('u1', 'g1')).fastMode).toBe(true);

    // User turns Fast Mode ON, server turns fastMode OFF with serverOverride ON -> overrides user to OFF
    await svc.updateUserSettings('u1', { fastMode: true });
    await svc.updateGuildSettings('g1', { serverOverride: true, fastMode: false });
    expect((await svc.resolveEffectiveSettings('u1', 'g1')).fastMode).toBe(false);
  });

  it('executes Fast Mode in MessageOrchestrator skipping triage/memory/tools and using only last 5 messages', async () => {
    const getRecentSpy = vi.fn(async (_key: string, limit?: number) => {
      const all: ConversationMessage[] = Array.from({ length: 8 }, (_, i) => ({
        role: i % 2 === 0 ? 'user' : 'model',
        content: `msg-${i + 1}`,
        authorName: i % 2 === 0 ? 'UserA' : undefined,
        timestamp: new Date(),
      }));
      return limit ? all.slice(-limit) : all;
    });
    const appendSpy = vi.fn(async () => undefined);
    const triageSpy = vi.fn();
    const finalized: string[] = [];

    const fastLlm: ILlmPort = {
      createInteraction: vi.fn(),
      deleteInteraction: vi.fn(),
      async *streamInteraction(params): AsyncIterable<LlmStreamEvent> {
        // 5 recent messages + 1 current message = 6 turns
        expect(params.input).toHaveLength(6);
        expect(params.systemInstruction).toBe('maomao-fast-prompt');
        yield { type: 'text_delta', text: 'fast reply' };
        yield {
          type: 'completed',
          result: {
            interactionId: 'groq-1',
            modelUsed: MODELS.GROQ_GPT_OSS_20B,
            text: 'fast reply',
            toolCalls: [],
            citations: [],
            usage: { inputTokens: 30, cachedTokens: 0, thoughtTokens: 0, outputTokens: 4 },
          },
        };
      },
    };

    const userRepo: IUserRepository = { getById: async () => null, upsert: vi.fn() };
    const guildRepo: IGuildRepository = { getById: async () => null, upsert: vi.fn() };
    const quotaRepo: IQuotaRepository = {
      getDailyUsage: async () => null,
      getMonthlySpendUsd: async () => 0,
      bulkIncrementUsage: async () => undefined,
    };
    const flusher: IUsageFlusher = {
      enqueue: () => undefined,
      flush: async () => undefined,
      start: () => undefined,
      stop: async () => undefined,
    };
    const convRepo: IConversationRepository = {
      getRecent: getRecentSpy,
      append: appendSpy,
      clear: async () => undefined,
      clearByPrefix: async () => 0,
    };
    const idempRepo: IIdempotencyRepository = {
      tryAcquire: async () => true,
      sweepCache: () => 0,
      clearCache: () => undefined,
      getCacheSize: () => 0,
    };
    const transport: ITransportPort = {
      startStreamReply: async () => ({
        update: vi.fn().mockResolvedValue(undefined),
        finalize: async (c) => void finalized.push(c),
        fail: vi.fn().mockResolvedValue(undefined),
        stopTyping: vi.fn(),
      }),
      sendNotice: vi.fn().mockResolvedValue(undefined),
    };

    const orchestrator = new MessageOrchestrator({
      systemPrompt: 'full-prompt',
      fastSystemPrompt: 'maomao-fast-prompt',
      fastLlm,
      ownerGuildId: 'owner-guild',
      enableGoogleSearch: true,
      enableFileSearch: true,
      idempotencyRepo: idempRepo,
      conversationRepo: convRepo,
      settingsService: new EffectiveSettingsService(userRepo, guildRepo),
      quotaService: new DailyQuotaService(quotaRepo, flusher),
      rateLimiter: new RateLimiterService(),
      budgetGuard: new BudgetGuardService(flusher, quotaRepo, 10),
      mediaRouter: new MediaRouterService('owner-guild', makeMockFiles()),
      triageService: new TriageService({ triage: triageSpy }),
      promptAssembler: new PromptAssembler(),
      toolLoop: new ToolLoopOrchestrator(fastLlm, new ToolRegistry()),
      transport,
    });

    await orchestrator.handleMessage(makeNormalizedMessage({ cleanContent: 'hello' }));
    expect(getRecentSpy).toHaveBeenCalledWith(expect.any(String), 5);
    expect(triageSpy).not.toHaveBeenCalled();
    expect(finalized).toEqual(['fast reply']);
    expect(appendSpy).toHaveBeenCalledTimes(1);
  });

  it('resolves outgoing @username/@nickname/@displayName to <@userId> while preserving code blocks and emails', () => {
    const candidates = [
      {
        id: '123456789012345678',
        username: 'ixmuted',
        displayName: 'Ankit',
        nickname: 'BossMan',
        globalName: 'Ankit Dev',
      },
    ];
    expect(formatUserIdentity(candidates[0]!)).toContain('ping: <@123456789012345678>');
    expect(formatUserIdentity(candidates[0]!)).toContain('nick: BossMan');

    const raw =
      'shut up @ixmuted and @BossMan, email me at test@ixmuted.com and check `@ixmuted` or ```@Ankit``` and @everyone';
    const resolved = resolveOutgoingUserMentions(raw, candidates);
    expect(resolved).toBe(
      'shut up <@123456789012345678> and <@123456789012345678>, email me at test@ixmuted.com and check `@ixmuted` or ```@Ankit``` and @everyone',
    );
  });

  it('falls through from Fast Mode to full Gemma chat chain (triage + toolLoop) when all Groq models fail', async () => {
    const fetchMock = vi.fn(
      async () => new Response('rate limited', { status: 429 }),
    ) as unknown as typeof fetch;
    const groqOnly = new GroqAdapter({
      apiKeys: ['gsk_test_key'],
      models: [
        MODELS.GROQ_GPT_OSS_20B,
        MODELS.GROQ_GPT_OSS_120B,
        MODELS.GROQ_QWEN_27B,
        MODELS.GROQ_ALLAM_7B,
      ],
      fetchImpl: fetchMock,
    });

    // Verify standalone GroqAdapter throws GroqExhaustedError when all 4 models fail
    await expect(
      (async () => {
        for await (const _ev of groqOnly.streamInteraction({
          systemInstruction: 'sys',
          input: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
          thinkingLevel: 'low',
        })) {
          // noop
        }
      })(),
    ).rejects.toThrow(GroqExhaustedError);
    expect(fetchMock).toHaveBeenCalledTimes(4);

    // Now test orchestrator fall-through to full Gemma pipeline (with triage + toolLoop)
    const triageSpy = vi.fn().mockResolvedValue({
      isSevereViolation: false,
      isPromptInjection: false,
      thinkingLevel: 'low',
      needsUrlContext: false,
      needsGoogleSearch: false,
      memoryWorthy: false,
      decisionTokens: 10,
    });
    const gemmaLlm: ILlmPort = {
      createInteraction: vi.fn(),
      deleteInteraction: vi.fn(),
      async *streamInteraction(): AsyncIterable<LlmStreamEvent> {
        yield { type: 'text_delta', text: 'full gemma pipeline reply' };
        yield {
          type: 'completed',
          result: {
            interactionId: 'gemma-1',
            modelUsed: MODELS.GEMMA_31B,
            text: 'full gemma pipeline reply',
            toolCalls: [],
            citations: [],
            usage: { inputTokens: 40, cachedTokens: 0, thoughtTokens: 0, outputTokens: 6 },
          },
        };
      },
    };

    const finalized: string[] = [];
    const orchestrator = new MessageOrchestrator({
      systemPrompt: 'full-prompt',
      fastSystemPrompt: 'fast-prompt',
      fastLlm: new GroqAdapter({ apiKeys: [] }), // 0 keys -> immediate GroqExhaustedError
      ownerGuildId: 'owner-guild',
      enableGoogleSearch: false,
      enableFileSearch: false,
      idempotencyRepo: {
        tryAcquire: async () => true,
        sweepCache: () => 0,
        clearCache: () => undefined,
        getCacheSize: () => 0,
      },
      conversationRepo: {
        getRecent: async () => [],
        append: async () => undefined,
        clear: async () => undefined,
        clearByPrefix: async () => 0,
      },
      settingsService: new EffectiveSettingsService(
        { getById: async () => null, upsert: vi.fn() },
        { getById: async () => null, upsert: vi.fn() },
      ),
      quotaService: new DailyQuotaService(
        {
          getDailyUsage: async () => null,
          getMonthlySpendUsd: async () => 0,
          bulkIncrementUsage: async () => undefined,
        },
        {
          enqueue: () => undefined,
          flush: async () => undefined,
          start: () => undefined,
          stop: async () => undefined,
        },
      ),
      rateLimiter: new RateLimiterService(),
      budgetGuard: new BudgetGuardService(
        {
          enqueue: () => undefined,
          flush: async () => undefined,
          start: () => undefined,
          stop: async () => undefined,
        },
        {
          getDailyUsage: async () => null,
          getMonthlySpendUsd: async () => 0,
          bulkIncrementUsage: async () => undefined,
        },
        10,
      ),
      mediaRouter: new MediaRouterService('owner-guild', makeMockFiles()),
      triageService: new TriageService({ triage: triageSpy }),
      promptAssembler: new PromptAssembler(),
      toolLoop: new ToolLoopOrchestrator(gemmaLlm, new ToolRegistry()),
      transport: {
        startStreamReply: async () => ({
          update: vi.fn().mockResolvedValue(undefined),
          finalize: async (c) => void finalized.push(c),
          fail: vi.fn().mockResolvedValue(undefined),
          stopTyping: vi.fn(),
        }),
        sendNotice: vi.fn().mockResolvedValue(undefined),
      },
    });

    await orchestrator.handleMessage(makeNormalizedMessage({ cleanContent: 'yo' }));
    expect(triageSpy).toHaveBeenCalledOnce();
    expect(finalized).toEqual(['full gemma pipeline reply']);
  });

  it('forces Fast Mode with NO Gemma fallback for non-owner servers and DMs, and includes DM/server/channel metadata', async () => {
    const seenInputs: string[] = [];
    const triageSpy = vi.fn();
    const gemmaSpy = vi.fn();
    const failedNotices: string[] = [];
    const finalized: string[] = [];

    const fastLlmOk: ILlmPort = {
      createInteraction: vi.fn(),
      deleteInteraction: vi.fn(),
      async *streamInteraction(params): AsyncIterable<LlmStreamEvent> {
        const lastTurn = params.input[params.input.length - 1];
        const textPart = lastTurn?.parts.find((pt) => pt.type === 'text');
        if (textPart && textPart.type === 'text') seenInputs.push(textPart.text);
        yield { type: 'text_delta', text: 'ok' };
        yield {
          type: 'completed',
          result: {
            interactionId: 'groq-loc',
            modelUsed: MODELS.GROQ_GPT_OSS_20B,
            text: 'ok',
            toolCalls: [],
            citations: [],
            usage: { inputTokens: 10, cachedTokens: 0, thoughtTokens: 0, outputTokens: 2 },
          },
        };
      },
    };

    const makeOrch = (fastLlm: ILlmPort) =>
      new MessageOrchestrator({
        systemPrompt: 'full',
        fastSystemPrompt: 'fast',
        fastLlm,
        ownerGuildId: 'owner-guild',
        enableGoogleSearch: false,
        enableFileSearch: false,
        idempotencyRepo: {
          tryAcquire: async () => true,
          sweepCache: () => 0,
          clearCache: () => undefined,
          getCacheSize: () => 0,
        },
        conversationRepo: {
          getRecent: async () => [
            { role: 'user', content: 'old', messageId: 'm-old', authorName: 'Bob', timestamp: new Date() },
            { role: 'user', content: 'old-dup', messageId: 'm-old', authorName: 'Bob', timestamp: new Date() },
            { role: 'user', content: 'current-echo', messageId: 'msg-cur', authorName: 'Alice', timestamp: new Date() },
          ],
          append: async () => undefined,
          clear: async () => undefined,
          clearByPrefix: async () => 0,
        },
        settingsService: new EffectiveSettingsService(
          // Even with fastMode: false in DB, non-owner & DM are locked to Fast Mode
          {
            getById: async (id) => ({
              userId: id,
              schemaVersion: 2,
              timezone: 'UTC',
              responseFormat: 'text',
              continuousReply: false,
              memoryEnabled: true,
              memoryIncludeSensitive: false,
              memoryShowFooter: true,
              memoryVersion: 0,
              fastMode: false,
              updatedAt: new Date(),
            }),
            upsert: vi.fn(),
          },
          { getById: async () => null, upsert: vi.fn() },
        ),
        quotaService: new DailyQuotaService(
          { getDailyUsage: async () => null, getMonthlySpendUsd: async () => 0, bulkIncrementUsage: async () => undefined },
          { enqueue: () => undefined, flush: async () => undefined, start: () => undefined, stop: async () => undefined },
        ),
        rateLimiter: new RateLimiterService(),
        budgetGuard: new BudgetGuardService(
          { enqueue: () => undefined, flush: async () => undefined, start: () => undefined, stop: async () => undefined },
          { getDailyUsage: async () => null, getMonthlySpendUsd: async () => 0, bulkIncrementUsage: async () => undefined },
          10,
        ),
        mediaRouter: new MediaRouterService('owner-guild', makeMockFiles()),
        triageService: new TriageService({ triage: triageSpy }),
        promptAssembler: new PromptAssembler(),
        toolLoop: new ToolLoopOrchestrator(
          { createInteraction: vi.fn(), deleteInteraction: vi.fn(), streamInteraction: gemmaSpy } as unknown as ILlmPort,
          new ToolRegistry(),
        ),
        transport: {
          startStreamReply: async () => ({
            update: vi.fn().mockResolvedValue(undefined),
            finalize: async (c) => void finalized.push(c),
            fail: async (m) => void failedNotices.push(m),
            stopTyping: vi.fn(),
          }),
          sendNotice: vi.fn().mockResolvedValue(undefined),
        },
      });

    // 1. DM + Server location metadata
    const okOrch = makeOrch(fastLlmOk);
    await okOrch.handleMessage(
      makeNormalizedMessage({
        messageId: 'msg-cur',
        guildId: null,
        isDm: true,
        isOwnerGuild: false,
        cleanContent: 'where am i',
      }),
    );
    await okOrch.handleMessage(
      makeNormalizedMessage({
        messageId: 'msg-srv',
        guildId: 'other-guild',
        guildName: 'Cool Server',
        channelId: 'ch-9',
        channelName: 'general',
        isDm: false,
        isOwnerGuild: false,
        cleanContent: 'where am i now',
      }),
    );

    expect(seenInputs[0]).toContain('Location: DM');
    expect(seenInputs[0]).toContain('User Time: ');
    expect(seenInputs[0]).toContain('Tokyo Time: ');
    expect(seenInputs[1]).toContain('Location: Server (Cool Server) | Channel: #general');
    expect(seenInputs[1]).toContain('User Time: ');
    expect(seenInputs[1]).toContain('Tokyo Time: ');
    expect(triageSpy).not.toHaveBeenCalled();
    expect(gemmaSpy).not.toHaveBeenCalled();
    expect(finalized).toEqual(['ok', 'ok']);

    // 2. Groq failure in non-owner server MUST NOT fall back to Gemma
    const failOrch = makeOrch(new GroqAdapter({ apiKeys: [] }));
    await failOrch.handleMessage(
      makeNormalizedMessage({
        messageId: 'msg-fail',
        guildId: 'other-guild',
        isDm: false,
        isOwnerGuild: false,
        cleanContent: 'hello',
      }),
    );
    expect(triageSpy).not.toHaveBeenCalled();
    expect(gemmaSpy).not.toHaveBeenCalled();
    expect(failedNotices).toHaveLength(1);
  });

  it('deduplicates repeated messageIds and includes location metadata in PromptAssembler', () => {
    const assembler = new PromptAssembler();
    const assembled = assembler.assemble({
      baseSystemPrompt: 'sys',
      recentMessages: [
        { role: 'user', content: 'first', messageId: 'm1', authorName: 'A', timestamp: new Date() },
        { role: 'user', content: 'first-dup', messageId: 'm1', authorName: 'A', timestamp: new Date() },
        { role: 'model', content: 'reply-1', timestamp: new Date() },
        { role: 'user', content: 'cur-dup', messageId: 'm-cur', authorName: 'A', timestamp: new Date() },
      ],
      currentMessage: makeNormalizedMessage({
        messageId: 'm-cur',
        guildId: 'g-2',
        guildName: 'Lab',
        channelName: 'bot-spam',
        isDm: false,
        isOwnerGuild: true,
        cleanContent: 'latest',
      }),
      mediaParts: [],
      userTimezone: 'UTC',
    });

    // 2 deduped history turns + 1 current turn = 3 turns
    expect(assembled.turns).toHaveLength(3);
    const histText = assembled.turns[0]?.parts[0];
    expect(histText?.type === 'text' ? histText.text : '').toMatch(/^\[.+\] \[A\]: first-dup$/);
    const modelHistText = assembled.turns[1]?.parts[0];
    expect(modelHistText?.type === 'text' ? modelHistText.text : '').toBe('reply-1');
    const curText = assembled.turns[2]?.parts[0];
    const curStr = curText?.type === 'text' ? curText.text : '';
    expect(curStr).toContain('Location: Server (Lab) | Channel: #bot-spam');
    expect(curStr).toContain('User Time: ');
    expect(curStr).toContain('Tokyo Time: ');
  });

  it('uses per-user customApiKey override in GroqAdapter when provided and defaults to global keys when omitted', async () => {
    const authHeaders: string[] = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      authHeaders.push(headers.Authorization ?? '');
      return makeSseResponse([
        'data: {"id":"chatcmpl-ck","choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2}}\n\n',
        'data: [DONE]\n\n',
      ]);
    }) as unknown as typeof fetch;

    const adapter = new GroqAdapter({
      apiKeys: ['gsk_global_key'],
      models: [MODELS.GROQ_GPT_OSS_20B],
      fetchImpl: fetchMock,
    });

    for await (const _ev of adapter.streamInteraction({
      systemInstruction: 'sys',
      input: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
      customApiKey: 'gsk_user_custom_1234',
      thinkingLevel: 'low',
    })) {
      // consume
    }
    for await (const _ev of adapter.streamInteraction({
      systemInstruction: 'sys',
      input: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
      thinkingLevel: 'low',
    })) {
      // consume
    }

    expect(authHeaders).toEqual(['Bearer gsk_user_custom_1234', 'Bearer gsk_global_key']);
  });
});
