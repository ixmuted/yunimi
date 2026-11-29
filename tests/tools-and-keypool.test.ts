import { describe, expect, it, vi } from 'vitest';
import type { GoogleGenAI } from '@google/genai';
import {
  GeminiKeyPool,
  GeminiPoolExhaustedError,
  classifyPoolError,
} from '../src/adapters/gemini/key-pool.js';
import { GeminiDecisionsAdapter } from '../src/adapters/gemini/decisions.adapter.js';
import { buildModelAwareInteractionPayload } from '../src/adapters/gemini/interactions.adapter.js';
import { MediaSearchAdapter } from '../src/adapters/http/media-search.adapter.js';
import { parseGeminiApiKeys } from '../src/config/env.schema.js';
import { DiscordInfoCapabilityPack } from '../src/core/agent/tools/packs/discord-info.pack.js';
import { DiscordModCapabilityPack } from '../src/core/agent/tools/packs/discord-mod.pack.js';
import { DiscordMsgCapabilityPack } from '../src/core/agent/tools/packs/discord-msg.pack.js';
import { MediaFindCapabilityPack } from '../src/core/agent/tools/packs/media-find.pack.js';
import { MemoryCapabilityPack } from '../src/core/agent/tools/packs/memory.pack.js';
import {
  TimeScheduleCapabilityPack,
  parseReminderTime,
} from '../src/core/agent/tools/packs/time-schedule.pack.js';
import { ToolRegistry } from '../src/core/agent/tools/tool-registry.js';
import {
  createEmptySideEffects,
  type ToolExecutionContext,
} from '../src/core/agent/tools/tool.types.js';
import type { GuildMemoryService } from '../src/core/memory/guild-memory.service.js';
import type { MemoryService } from '../src/core/memory/memory.service.js';
import type {
  DiscordPermName,
  IDiscordActionsPort,
} from '../src/core/ports/discord-actions.port.js';
import type {
  IReminderRepository,
  ScheduledReminder,
} from '../src/core/ports/reminder.port.js';
import type { NormalizedMessage } from '../src/core/ports/transport.port.js';
import type { EffectiveSettingsService } from '../src/core/settings/effective-settings.service.js';
import { ReminderPollerJob } from '../src/jobs/reminder-poller.job.js';

function makeMsg(overrides: Partial<NormalizedMessage> = {}): NormalizedMessage {
  return {
    messageId: 'm-100',
    channelId: 'ch-100',
    guildId: 'g-100',
    isDm: false,
    isOwnerGuild: true,
    authorId: 'u-1',
    authorName: 'Alice',
    authorUsername: 'alice',
    timestampIso: '2026-11-29T12:00:00.000Z',
    content: 'hi',
    cleanContent: 'hi',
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

function makeCtx(overrides: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  return {
    userId: 'u-1',
    guildId: 'g-100',
    channelId: 'ch-100',
    isDm: false,
    timezone: 'UTC',
    allowedChannels: new Set(['ch-100', 'ch-200']),
    callerPermissions: new Set<DiscordPermName>(),
    botPermissions: new Set<DiscordPermName>([
      'ManageMessages',
      'CreatePublicThreads',
      'SendMessagesInThreads',
      'ManageThreads',
      'SendMessages',
      'SendPolls',
      'AddReactions',
      'EmbedLinks',
      'ViewChannel',
    ]),
    features: {
      userMemoryEnabled: true,
      serverMemoryEnabled: true,
      giphyEnabled: true,
      serverPolicy: { allowModPin: false },
    },
    memoryCtx: { kind: 'guild', userId: 'u-1', guildId: 'g-100' },
    currentMessage: makeMsg(),
    recentMessages: [],
    sideEffects: createEmptySideEffects(),
    getLastBotMessage: () => undefined,
    urlContextActive: false,
    ...overrides,
  };
}

describe('GeminiKeyPool — 3-Tier Cooldown & 2D Failover', () => {
  it('parses & deduplicates GEMINI_API_KEYS + GEMINI_API_KEY and never leaks raw keys in health snapshot', () => {
    const keys = parseGeminiApiKeys({
      GEMINI_API_KEYS: 'AIzaSecretKey1111, AIzaSecretKey2222, AIzaSecretKey1111',
      GEMINI_API_KEY: 'AIzaSecretKey3333',
    });
    expect(keys).toEqual(['AIzaSecretKey1111', 'AIzaSecretKey2222', 'AIzaSecretKey3333']);

    const pool = new GeminiKeyPool({
      apiKeys: keys,
      clientFactory: () => ({}) as GoogleGenAI,
    });
    const snap = pool.getHealthSnapshot();
    expect(snap.totalKeys).toBe(3);
    expect(snap.healthyKeys).toBe(3);
    const json = JSON.stringify(snap);
    expect(json).not.toContain('AIzaSecretKey1111');
    expect(json).not.toContain('AIzaSecretKey2222');
    expect(json).toContain('key#1 (...1111)');
  });

  it('executes 2D failover (all keys on model 1 before model 2) with Tier 1 soft cooldown & Tier 2 escalation', async () => {
    let clock = 1_000_000;
    const pool = new GeminiKeyPool({
      apiKeys: ['key-aaaa', 'key-bbbb'],
      clientFactory: (k) => ({ tag: k }) as unknown as GoogleGenAI,
      now: () => clock,
      random: () => 0.5, // deterministic 0 jitter
    });

    const attempts: string[] = [];
    const res = await pool.executeWithFailover(
      ['gemini-4-hydrogen', 'gemma-4-31b-it'],
      async (client, model) => {
        const tag = (client as unknown as { tag: string }).tag;
        attempts.push(`${model}:${tag}`);
        if (model === 'gemini-4-hydrogen' && tag === 'key-aaaa') {
          throw Object.assign(new Error('429 rate limit burst'), { status: 429 });
        }
        return 'ok';
      },
    );

    expect(res.value).toBe('ok');
    expect(res.modelUsed).toBe('gemini-4-hydrogen');
    expect(attempts).toEqual(['gemini-4-hydrogen:key-aaaa', 'gemini-4-hydrogen:key-bbbb']);
    expect(pool.getHealthSnapshot().tier1CooldownKeys).toBe(1);

    // Escalate key-aaaa on gemini-4-hydrogen to Tier 2 after 3 Tier-1 hits within 5 min
    clock += 20_000; // Tier 1 (15s) expired
    const lease2 = pool.acquire('gemini-4-hydrogen', new Set([1]))!;
    pool.reportFailure(lease2, Object.assign(new Error('429 burst #2'), { status: 429 }));
    clock += 35_000; // Tier 1 (30s) expired
    const lease3 = pool.acquire('gemini-4-hydrogen', new Set([1]))!;
    const escalated = pool.reportFailure(
      lease3,
      Object.assign(new Error('429 burst #3'), { status: 429 }),
    );
    expect(escalated.tier).toBe(2);
    expect(pool.getHealthSnapshot().tier2QuotaKeys).toBe(1);

    // Key-aaaa is still healthy for gemma-4-31b-it (per-model Tier 2 isolation!)
    const gemmaLease = pool.acquire('gemma-4-31b-it', new Set([1]));
    expect(gemmaLease?.keyIndex).toBe(0);
  });

  it('quarantines Tier 3 auth/billing keys with Half-Open single-probe recovery and permanent disable on invalid key', async () => {
    let clock = 10_000_000;
    const pool = new GeminiKeyPool({
      apiKeys: ['key-bad1', 'key-bill'],
      clientFactory: (k) => ({ tag: k }) as unknown as GoogleGenAI,
      now: () => clock,
      random: () => 0.5,
      tier3QuarantineMs: 60_000,
    });

    const l0 = pool.acquire('gemini-4-hydrogen')!;
    const c0 = pool.reportFailure(
      l0,
      Object.assign(new Error('API_KEY_INVALID: bad key'), { status: 400 }),
    );
    expect(c0.tier).toBe(3);
    expect(c0.permanent).toBe(true);

    const l1 = pool.acquire('gemini-4-hydrogen')!;
    const c1 = pool.reportFailure(
      l1,
      Object.assign(new Error('PERMISSION_DENIED: BILLING_DISABLED'), { status: 403 }),
    );
    expect(c1.tier).toBe(3);
    expect(c1.permanent).toBe(false);

    // Both keys unavailable right now -> throws GeminiPoolExhaustedError
    await expect(
      pool.executeWithFailover(['gemini-4-hydrogen'], async () => 'never'),
    ).rejects.toBeInstanceOf(GeminiPoolExhaustedError);

    // Advance past 60s quarantine -> exactly ONE Half-Open probe allowed
    clock += 65_000;
    const probe1 = pool.acquire('gemini-4-hydrogen');
    expect(probe1?.isHalfOpenProbe).toBe(true);
    expect(probe1?.keyIndex).toBe(1);

    // Concurrent caller cannot acquire second probe while first is in flight
    const concurrent = pool.acquire('gemini-4-hydrogen');
    expect(concurrent).toBeNull();

    // Probe succeeds -> key #2 restored to HEALTHY!
    pool.reportSuccess(probe1!);
    expect(pool.getHealthSnapshot().healthyKeys).toBe(1);
    expect(pool.getHealthSnapshot().permanentlyDisabledKeys).toBe(1);

    // Tier 0 client error does not penalize keys
    expect(classifyPoolError(Object.assign(new Error('Bad schema'), { status: 400 })).tier).toBe(0);
  });
});

describe('Action-Multiplexed Capability Packs & ToolRegistry Middleware', () => {
  const makeMockDiscord = (): IDiscordActionsPort => ({
    pinMessage: vi.fn().mockResolvedValue({ ok: true, data: { messageId: 'm-100' } }),
    createThread: vi.fn().mockResolvedValue({ ok: true, data: { threadId: 'th-1', name: 't' } }),
    createPoll: vi.fn().mockResolvedValue({ ok: true, data: { messageId: 'p-1' } }),
    sendDirectMessage: vi.fn().mockResolvedValue({ ok: true, data: { messageId: 'dm-1' } }),
    sendChannelMessage: vi.fn().mockResolvedValue({ ok: true, data: { messageId: 'chm-1' } }),
    editBotMessage: vi.fn().mockResolvedValue({ ok: true, data: { messageId: 'bot-1' } }),
    deleteBotMessage: vi.fn().mockResolvedValue({ ok: true, data: { messageId: 'bot-1' } }),
    addReaction: vi.fn().mockResolvedValue({ ok: true, data: { emoji: '🔥' } }),
    getUserProfile: vi.fn().mockResolvedValue({ ok: true, data: { userId: 'u-1' } as never }),
    getServerInfo: vi.fn().mockResolvedValue({ ok: true, data: { guildId: 'g-100' } as never }),
    getChannelInfo: vi.fn().mockResolvedValue({ ok: false, error: 'Channel not found or access denied.' }),
    listServerEmojis: vi.fn().mockResolvedValue({ ok: true, data: { emojis: [], totalCount: 0, truncated: false } }),
    listServerStickers: vi.fn().mockResolvedValue({ ok: true, data: { stickers: [] } }),
  });

  it('prunes schemas dynamically by role/context for token efficiency and blocks non-admin mod actions before Discord API', async () => {
    const discord = makeMockDiscord();
    const mediaSearch = new MediaSearchAdapter(undefined); // no GIPHY key
    const registry = new ToolRegistry()
      .register(new MemoryCapabilityPack({} as MemoryService, {} as GuildMemoryService))
      .register(new TimeScheduleCapabilityPack({} as EffectiveSettingsService))
      .register(new DiscordModCapabilityPack(discord))
      .register(new DiscordMsgCapabilityPack(discord))
      .register(new DiscordInfoCapabilityPack(discord))
      .register(new MediaFindCapabilityPack(mediaSearch));

    // 1. Regular guild user: discord_mod is OMITTED (0 tokens), media_find narrowed to ["meme"]
    const regularCtx = makeCtx();
    const regularSession = registry.createTurnSession(regularCtx);
    const regularNames = regularSession.declarations.map((d) => d.name);
    expect(regularNames).not.toContain('discord_mod');
    expect(regularNames).toContain('discord_info');
    expect(regularNames).toContain('media_find');
    expect(Object.isFrozen(regularSession.declarations)).toBe(true);

    const mediaDecl = regularSession.declarations.find((d) => d.name === 'media_find')!;
    const kindProp = (mediaDecl.parameters['properties'] as Record<string, { enum: string[] }>)['kind']!;
    expect(kindProp.enum).toEqual(['meme']);

    // Attempting to call discord_mod as regular user is blocked BEFORE IDiscordActionsPort
    const denied = await regularSession.dispatch('discord_mod', { action: 'pin' });
    expect(denied.ok).toBe(false);
    expect(discord.pinMessage).not.toHaveBeenCalled();

    // 2. Mod (ManageMessages only): sees discord_mod narrowed to ["poll"] only; pin still blocked!
    const modSession = registry.createTurnSession(
      makeCtx({ callerPermissions: new Set(['ManageMessages']) }),
    );
    const modDecl = modSession.declarations.find((d) => d.name === 'discord_mod')!;
    const modActions = (modDecl.parameters['properties'] as Record<string, { enum: string[] }>)['action']!;
    expect(modActions.enum).toEqual(['poll']);

    const modPinDenied = await modSession.dispatch('discord_mod', { action: 'pin' });
    expect(modPinDenied.ok).toBe(false);
    expect(discord.pinMessage).not.toHaveBeenCalled();

    // 3. DM user: discord_info & discord_mod omitted (0 tokens)
    const dmSession = registry.createTurnSession(makeCtx({ isDm: true, guildId: undefined }));
    expect(dmSession.declarations.map((d) => d.name)).not.toContain('discord_info');
    expect(dmSession.declarations.map((d) => d.name)).not.toContain('discord_mod');
  });

  it('enforces author_or_admin on bot message delete/edit and anti-exfiltration lock on memory.search', async () => {
    const discord = makeMockDiscord();
    const registry = new ToolRegistry()
      .register(new DiscordMsgCapabilityPack(discord))
      .register(new MemoryCapabilityPack({} as MemoryService, {} as GuildMemoryService));

    // Non-author non-admin cannot delete another user's bot reply
    const otherUserCtx = makeCtx({
      userId: 'u-other',
      getLastBotMessage: () => ({
        messageId: 'bot-1',
        channelId: 'ch-100',
        requesterUserId: 'u-owner',
        createdAt: Date.now(),
      }),
    });
    const resDenied = await registry
      .createTurnSession(otherUserCtx)
      .dispatch('discord_msg', { action: 'delete', msg_id: 'bot-1' });
    expect(resDenied.ok).toBe(false);
    if (!resDenied.ok) expect(resDenied.code).toBe('PERMISSION_DENIED');
    expect(discord.deleteBotMessage).not.toHaveBeenCalled();

    // Original requester CAN delete and sets abortReply side effect
    const ownerCtx = makeCtx({
      userId: 'u-owner',
      getLastBotMessage: () => ({
        messageId: 'bot-1',
        channelId: 'ch-100',
        requesterUserId: 'u-owner',
        createdAt: Date.now(),
      }),
    });
    const resAllowed = await registry
      .createTurnSession(ownerCtx)
      .dispatch('discord_msg', { action: 'delete', msg_id: 'bot-1' });
    expect(resAllowed.ok).toBe(true);
    expect(ownerCtx.sideEffects.abortReply).toBe(true);

    // Anti-exfiltration: memory.search is excluded when urlContextActive === true
    const urlCtx = makeCtx({ urlContextActive: true });
    const urlSession = registry.createTurnSession(urlCtx);
    const memDecl = urlSession.declarations.find((d) => d.name === 'memory')!;
    const memActions = (memDecl.parameters['properties'] as Record<string, { enum: string[] }>)['action']!;
    expect(memActions.enum).not.toContain('search');
    const exfilRes = await urlSession.dispatch('memory', { action: 'search', query: 'secret' });
    expect(exfilRes.ok).toBe(false);
  });

  it('blocks NSFW memes, queues clean URLs in sideEffects, parses reminder delays, and polls due reminders', async () => {
    // 1. MediaSearchAdapter SFW gate
    const fakeFetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: { get: () => '200' },
      text: async () =>
        JSON.stringify({
          memes: [
            { nsfw: true, spoiler: false, url: 'https://img.test/nsfw.jpg', title: 'bad' },
            {
              nsfw: false,
              spoiler: false,
              url: 'https://img.test/clean.jpg',
              title: 'Clean Cat',
              subreddit: 'wholesomememes',
              postLink: 'https://redd.it/abc',
            },
          ],
        }),
    }) as unknown as typeof fetch;

    const mediaAdapter = new MediaSearchAdapter(undefined, fakeFetch);
    const registry = new ToolRegistry().register(new MediaFindCapabilityPack(mediaAdapter));
    const ctx = makeCtx();
    const memeRes = await registry.createTurnSession(ctx).dispatch('media_find', { kind: 'meme' });
    expect(memeRes.ok).toBe(true);
    expect(ctx.sideEffects.pendingMemes).toHaveLength(1);
    expect(ctx.sideEffects.pendingMemes[0]!.url).toBe('https://img.test/clean.jpg');

    // 2. Reminder parsing + 30s ReminderPollerJob delivery
    const nowMs = Date.parse('2026-11-29T12:00:00.000Z');
    const parsed = parseReminderTime('in 20m', nowMs);
    expect(parsed?.toISOString()).toBe('2026-11-29T12:20:00.000Z');

    const stored: ScheduledReminder[] = [
      {
        _id: 'rem-1',
        userId: 'u-1',
        guildId: 'g-100',
        channelId: 'ch-100',
        isDm: false,
        message: 'Check deploy',
        fireAt: new Date(nowMs - 1_000),
        status: 'pending',
        createdAt: new Date(nowMs - 60_000),
      },
    ];
    const reminderRepo: IReminderRepository = {
      countPendingForUser: async () => stored.filter((r) => r.status === 'pending').length,
      createReminder: async (r) => void stored.push(r),
      claimDueReminders: async (now) =>
        stored.filter((r) => r.status === 'pending' && r.fireAt <= now),
      markStatus: async (id, status) => {
        const found = stored.find((r) => r._id === id);
        if (found) found.status = status;
      },
      setBirthday: async () => undefined,
      findDueBirthdays: async () => [],
      markBirthdayAnnounced: async () => undefined,
    };

    const sendMock = vi.fn().mockResolvedValue(undefined);
    const fakeClient = {
      channels: {
        cache: new Map([['ch-100', { isSendable: () => true, send: sendMock }]]),
        fetch: vi.fn(),
      },
    } as unknown as import('discord.js').Client;

    const poller = new ReminderPollerJob({ discordClient: fakeClient, reminderRepo });
    const tickRes = await poller.tick(new Date(nowMs));
    expect(tickRes.remindersSent).toBe(1);
    expect(stored[0]!.status).toBe('sent');
    expect(sendMock).toHaveBeenCalledOnce();
  });
});

describe('Hybrid Decision 1 Tool/Memory Routing + Gemini API Tool Retrieval', () => {
  it('routes tools and memory prefetch via Decision 1 noul probabilities in one pass', async () => {
    const mockClient = {
      decisions: {
        create: vi.fn().mockResolvedValue({
          answers: {
            is_severe_violation: { type: 'noul', noul: 0.01 },
            is_prompt_injection: { type: 'noul', noul: 0.02 },
            needs_url_context: { type: 'noul', noul: 0.05 },
            needs_google_search: { type: 'noul', noul: 0.1 },
            memory_worthy: { type: 'noul', noul: 0.8 },
            needs_memory_prefetch: { type: 'noul', noul: 0.72 },
            needs_memory_tool: { type: 'noul', noul: 0.88 },
            needs_time_tool: { type: 'noul', noul: 0.91 },
            needs_discord_mod_tool: { type: 'noul', noul: 0.04 },
            needs_discord_msg_tool: { type: 'noul', noul: 0.03 },
            needs_discord_info_tool: { type: 'noul', noul: 0.02 },
            needs_media_tool: { type: 'noul', noul: 0.05 },
          },
          usage: { total_input_tokens: 180 },
        }),
      },
    } as unknown as GoogleGenAI;

    const adapter = new GeminiDecisionsAdapter(mockClient);
    const res = await adapter.triage({
      userMessage: 'Remind me in 20m and remember I prefer TypeScript',
      hasMedia: false,
      hasUrls: false,
      hasForwardedContent: false,
      guildId: 'g-1',
      isOwnerGuild: true,
    });

    expect(res.needsMemoryPrefetch).toBe(true);
    expect(res.routedToolPacks).toEqual(['memory', 'time_schedule']);
    expect(res.decisionDegraded).toBe(false);
  });

  it('emits tool_search + defer_loading on gemini-4-hydrogen and strips them on Gemma 4 fallback', () => {
    const registry = new ToolRegistry()
      .register(new TimeScheduleCapabilityPack({} as EffectiveSettingsService))
      .register(new MediaFindCapabilityPack(new MediaSearchAdapter(undefined)));

    const ctx = makeCtx({
      routedToolPacks: new Set(['time_schedule']),
      decisionDegraded: false,
    });
    const session = registry.createTurnSession(ctx);

    const timeDecl = session.declarations.find((d) => d.name === 'time_schedule')!;
    const mediaDecl = session.declarations.find((d) => d.name === 'media_find')!;
    expect(timeDecl.deferLoading).toBe(false);
    expect(mediaDecl.deferLoading).toBe(true);
    expect(mediaDecl.shortDescription).toBeTruthy();

    // Gemini 4 Hydrogen payload includes { type: 'tool_search' } + defer_loading: true on unrouted packs
    const hydrogenPayload = buildModelAwareInteractionPayload(
      {
        systemInstruction: 'sys',
        input: [{ role: 'user', parts: [{ type: 'text', text: 'remind me' }] }],
        tools: [...session.declarations],
        thinkingLevel: 'low',
      },
      'gemini-4-hydrogen',
      true,
    );
    const hTools = hydrogenPayload['tools'] as Array<Record<string, unknown>>;
    expect(hTools[0]).toEqual({ type: 'tool_search' });
    expect(hTools.find((t) => t['name'] === 'time_schedule')?.['defer_loading']).toBeUndefined();
    expect(hTools.find((t) => t['name'] === 'media_find')?.['defer_loading']).toBe(true);

    // Gemma 4 fallback strips tool_search/defer_loading and sends ONLY the eagerly routed tool
    const gemmaPayload = buildModelAwareInteractionPayload(
      {
        systemInstruction: 'sys',
        input: [{ role: 'user', parts: [{ type: 'text', text: 'remind me' }] }],
        tools: [...session.declarations],
        thinkingLevel: 'low',
      },
      'gemma-4-31b-it',
      true,
    );
    const gTools = gemmaPayload['tools'] as Array<Record<string, unknown>>;
    expect(gTools.some((t) => t['type'] === 'tool_search')).toBe(false);
    expect(gTools.map((t) => t['name'])).toEqual(['time_schedule']);
  });
});
