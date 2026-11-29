import type { GoogleGenAI } from '@google/genai';
import { describe, expect, it, vi } from 'vitest';
import { GeminiDecisionsAdapter } from '../../src/adapters/gemini/decisions.adapter.js';
import { buildModelAwareInteractionPayload } from '../../src/adapters/gemini/interactions.adapter.js';
import { MediaSearchAdapter } from '../../src/adapters/http/media-search.adapter.js';
import { ToolLoopOrchestrator } from '../../src/core/agent/tool-loop.orchestrator.js';
import { DiscordInfoCapabilityPack } from '../../src/core/agent/tools/packs/discord-info.pack.js';
import { DiscordMsgCapabilityPack } from '../../src/core/agent/tools/packs/discord-msg.pack.js';
import { MediaFindCapabilityPack } from '../../src/core/agent/tools/packs/media-find.pack.js';
import { MemoryCapabilityPack } from '../../src/core/agent/tools/packs/memory.pack.js';
import {
  TimeScheduleCapabilityPack,
  parseReminderTime,
} from '../../src/core/agent/tools/packs/time-schedule.pack.js';
import { ToolRegistry } from '../../src/core/agent/tools/tool-registry.js';
import type { GuildMemoryService } from '../../src/core/memory/guild-memory.service.js';
import type { MemoryService } from '../../src/core/memory/memory.service.js';
import type { ILlmPort, LlmCreateParams, LlmStreamEvent } from '../../src/core/ports/llm.port.js';
import type { IReminderRepository, ScheduledReminder } from '../../src/core/ports/reminder.port.js';
import type { EffectiveSettingsService } from '../../src/core/settings/effective-settings.service.js';
import { ReminderPollerJob } from '../../src/jobs/reminder-poller.job.js';
import {
  makeMockDiscordActions,
  makeNormalizedMessage,
  makeToolContext,
} from '../helpers/fixtures.js';

describe('Action-Multiplexed Capability Packs, Tool Retrieval & Reminders', () => {
  it('prunes schemas dynamically by context/GIPHY config and omits admin tools', async () => {
    const discord = makeMockDiscordActions();
    const registry = new ToolRegistry()
      .register(new MemoryCapabilityPack({} as MemoryService, {} as GuildMemoryService))
      .register(new TimeScheduleCapabilityPack({} as EffectiveSettingsService))
      .register(new DiscordMsgCapabilityPack(discord))
      .register(new DiscordInfoCapabilityPack(discord))
      .register(new MediaFindCapabilityPack(new MediaSearchAdapter(undefined)));

    const regularSession = registry.createTurnSession(makeToolContext());
    const regularNames = regularSession.declarations.map((d) => d.name);
    expect(regularNames).not.toContain('discord_mod');
    expect(regularNames).toContain('discord_info');
    expect(regularNames).toContain('media_find');
    expect(Object.isFrozen(regularSession.declarations)).toBe(true);

    const mediaDecl = regularSession.declarations.find((d) => d.name === 'media_find')!;
    const kindProp = (mediaDecl.parameters['properties'] as Record<string, { enum: string[] }>)['kind']!;
    expect(kindProp.enum).toEqual(['meme']);

    const denied = await regularSession.dispatch('discord_mod', { action: 'pin' });
    expect(denied.ok).toBe(false);
    expect(discord.pinMessage).not.toHaveBeenCalled();

    const dmSession = registry.createTurnSession(makeToolContext({ isDm: true, guildId: undefined }));
    expect(dmSession.declarations.map((d) => d.name)).not.toContain('discord_info');
  });

  it('enforces author_or_admin on bot message delete/edit and anti-exfiltration lock on memory.search', async () => {
    const discord = makeMockDiscordActions();
    const registry = new ToolRegistry()
      .register(new DiscordMsgCapabilityPack(discord))
      .register(new MemoryCapabilityPack({} as MemoryService, {} as GuildMemoryService));

    const otherUserCtx = makeToolContext({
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

    const ownerCtx = makeToolContext({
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

    // Anti-exfiltration in ToolLoopOrchestrator when url_context is active
    const seenToolNames: string[][] = [];
    const mockLlm: ILlmPort = {
      createInteraction: vi.fn(),
      deleteInteraction: vi.fn(),
      async *streamInteraction(params: LlmCreateParams): AsyncIterable<LlmStreamEvent> {
        seenToolNames.push((params.tools ?? []).map((t) => t.name));
        yield {
          type: 'completed',
          result: {
            interactionId: 'int-1',
            modelUsed: 'gemini-4-hydrogen',
            text: 'Summary complete.',
            toolCalls: [],
            citations: [],
            usage: { inputTokens: 10, cachedTokens: 0, thoughtTokens: 0, outputTokens: 5 },
          },
        };
      },
    };
    const loop = new ToolLoopOrchestrator(mockLlm, registry);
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
      toolContext: makeToolContext({ currentMessage: makeNormalizedMessage(), urlContextActive: true }),
    });
    const memDecl = registry
      .createTurnSession(makeToolContext({ urlContextActive: true }))
      .declarations.find((d) => d.name === 'memory')!;
    const memActions = (memDecl.parameters['properties'] as Record<string, { enum: string[] }>)['action']!;
    expect(memActions.enum).not.toContain('search');
    expect(seenToolNames[0]).toContain('memory');
  });

  it('blocks NSFW memes, queues clean URLs in sideEffects, parses reminder delays, and polls due reminders', async () => {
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
    const ctx = makeToolContext();
    const memeRes = await registry.createTurnSession(ctx).dispatch('media_find', { kind: 'meme' });
    expect(memeRes.ok).toBe(true);
    expect(ctx.sideEffects.pendingMemes[0]!.url).toBe('https://img.test/clean.jpg');

    const nowMs = Date.parse('2026-11-29T12:00:00.000Z');
    expect(parseReminderTime('in 20m', nowMs)?.toISOString()).toBe('2026-11-29T12:20:00.000Z');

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

  it('routes tools & memory prefetch via Decision 1 and emits tool_search + defer_loading on Hydrogen (stripped on Gemma 4)', async () => {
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
            needs_summary_tool: { type: 'noul', noul: 0.04 },
            needs_discord_msg_tool: { type: 'noul', noul: 0.03 },
            needs_discord_info_tool: { type: 'noul', noul: 0.02 },
            needs_media_tool: { type: 'noul', noul: 0.05 },
          },
          usage: { total_input_tokens: 180 },
        }),
      },
    } as unknown as GoogleGenAI;

    const res = await new GeminiDecisionsAdapter(mockClient).triage({
      userMessage: 'Remind me in 20m and remember I prefer TypeScript',
      hasMedia: false,
      hasUrls: false,
      hasForwardedContent: false,
      guildId: 'g-1',
      isOwnerGuild: true,
    });
    expect(res.needsMemoryPrefetch).toBe(true);
    expect(res.routedToolPacks).toEqual(['memory', 'time_schedule']);

    const registry = new ToolRegistry()
      .register(new TimeScheduleCapabilityPack({} as EffectiveSettingsService))
      .register(new MediaFindCapabilityPack(new MediaSearchAdapter(undefined)));

    const session = registry.createTurnSession(
      makeToolContext({ routedToolPacks: new Set(['time_schedule']), decisionDegraded: false }),
    );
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
    expect(hTools.find((t) => t['name'] === 'media_find')?.['defer_loading']).toBe(true);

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
