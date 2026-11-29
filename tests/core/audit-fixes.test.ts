import { describe, expect, it, vi } from 'vitest';
import { GemmaStreamThoughtFilter } from '../../src/adapters/gemini/interactions.adapter.js';
import { MongoKnowledgeSearchAdapter } from '../../src/adapters/mongo/repositories/knowledge.repo.js';
import { ToolLoopOrchestrator } from '../../src/core/agent/tool-loop.orchestrator.js';
import { MemoryCapabilityPack } from '../../src/core/agent/tools/packs/memory.pack.js';
import { TimeScheduleCapabilityPack } from '../../src/core/agent/tools/packs/time-schedule.pack.js';
import { ToolRegistry } from '../../src/core/agent/tools/tool-registry.js';
import { createEmptySideEffects, type ToolExecutionContext } from '../../src/core/agent/tools/tool.types.js';
import { checkNeverStore } from '../../src/core/memory/scope.policy.js';
import type { ILlmPort, LlmCreateParams, LlmStreamEvent } from '../../src/core/ports/llm.port.js';
import type { IReminderRepository, ScheduledReminder } from '../../src/core/ports/reminder.port.js';
import { makeNormalizedMessage } from '../helpers/fixtures.js';

function makeToolCtx(overrides: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  return {
    userId: 'user-1',
    guildId: 'guild-1',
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
    memoryCtx: { kind: 'guild', userId: 'user-1', guildId: 'guild-1' },
    currentMessage: makeNormalizedMessage(),
    recentMessages: [],
    sideEffects: createEmptySideEffects(),
    getLastBotMessage: () => undefined,
    urlContextActive: false,
    ...overrides,
  };
}

describe('Audit Regression Fixes', () => {
  it('Luhn check allows Discord snowflakes while blocking valid credit card numbers', () => {
    expect(checkNeverStore('Check user 123456789012345678 in Discord').blocked).toBe(false);
    expect(checkNeverStore('Message ID 1309876543210987654').blocked).toBe(false);
    expect(checkNeverStore('My card is 4532-0151-1283-0366').blocked).toBe(true);
    expect(checkNeverStore('My card is 4532 0151 1283 0366').blocked).toBe(true);
  });

  it('GemmaStreamThoughtFilter strips ghost thoughts split across arbitrary SSE chunks', () => {
    const filter = new GemmaStreamThoughtFilter();
    const chunks = ['Hello ', '<|chan', 'nel>thought\nsecret ', 'plan<chan', 'nel|>world!'];
    let out = '';
    for (const c of chunks) out += filter.push(c);
    out += filter.flush();
    expect(out).toBe('Hello world!');
  });

  it('blocks mutating memory and schedule actions when urlContextActive is true', async () => {
    const memoryService = {
      saveExplicit: vi.fn(async () => ({ saved: true, action: 'ADD' as const })),
      forget: vi.fn(async () => ({ deletedCount: 1, deletedIds: ['f1'] })),
      search: vi.fn(async () => []),
    };
    const guildMemoryService = {
      getMemberProfile: vi.fn(async () => null),
      getSocialEdge: vi.fn(async () => null),
    };
    const reminderRepo: IReminderRepository = {
      countPendingForUser: vi.fn(async () => 0),
      listPendingForUser: vi.fn(async () => []),
      cancelReminder: vi.fn(async () => true),
      createReminder: vi.fn(async () => undefined),
      claimDueReminders: vi.fn(async () => []),
      markStatus: vi.fn(async () => undefined),
      setBirthday: vi.fn(async () => undefined),
      findDueBirthdays: vi.fn(async () => []),
      markBirthdayAnnounced: vi.fn(async () => undefined),
    };
    const settingsService = { updateUserSettings: vi.fn(async () => undefined) };

    const registry = new ToolRegistry()
      .register(new MemoryCapabilityPack(memoryService as never, guildMemoryService as never))
      .register(new TimeScheduleCapabilityPack(settingsService as never, reminderRepo));

    const ctx = makeToolCtx({ urlContextActive: true });
    const session = registry.createTurnSession(ctx);

    const saveRes = await session.dispatch('memory', { action: 'save', fact: 'hacked' });
    expect(saveRes.ok).toBe(false);
    const remindRes = await session.dispatch('time_schedule', { action: 'remind', when: 'in 5m', text: 'spam' });
    expect(remindRes.ok).toBe(false);
    const listRes = await session.dispatch('time_schedule', { action: 'list_reminders' });
    expect(listRes.ok).toBe(true);
  });

  it('supports list_reminders and cancel_reminder in TimeScheduleCapabilityPack', async () => {
    const pending: ScheduledReminder[] = [
      {
        _id: 'rem-1',
        userId: 'user-1',
        channelId: 'ch-1',
        isDm: false,
        message: 'Drink water',
        fireAt: new Date(Date.now() + 60_000),
        status: 'pending',
        createdAt: new Date(),
      },
    ];
    const reminderRepo: IReminderRepository = {
      countPendingForUser: vi.fn(async () => pending.length),
      listPendingForUser: vi.fn(async () => pending),
      cancelReminder: vi.fn(async (_uid, id) => id === 'rem-1'),
      createReminder: vi.fn(async () => undefined),
      claimDueReminders: vi.fn(async () => []),
      markStatus: vi.fn(async () => undefined),
      setBirthday: vi.fn(async () => undefined),
      findDueBirthdays: vi.fn(async () => []),
      markBirthdayAnnounced: vi.fn(async () => undefined),
    };
    const pack = new TimeScheduleCapabilityPack({} as never, reminderRepo);
    const ctx = makeToolCtx();

    const listed = await pack.execute('list_reminders', {}, ctx);
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      expect((listed.data as { count: number }).count).toBe(1);
    }

    const cancelled = await pack.execute('cancel_reminder', { reminder_id: 'rem-1' }, ctx);
    expect(cancelled.ok).toBe(true);
  });

  it('prevents DM memory.save from setting global scope without explicit user approval', async () => {
    const saveExplicit = vi.fn(async () => ({ saved: true, action: 'ADD' as const }));
    const pack = new MemoryCapabilityPack({ saveExplicit } as never, {} as never);
    const dmCtx = makeToolCtx({
      isDm: true,
      guildId: undefined,
      memoryCtx: { kind: 'dm', userId: 'user-1' },
      currentMessage: makeNormalizedMessage({ cleanContent: 'remember I like matcha' }),
    });

    await pack.execute('save', { fact: 'Likes matcha', scope: 'global' }, dmCtx);
    expect(saveExplicit).toHaveBeenCalledWith(
      dmCtx.memoryCtx,
      expect.objectContaining({ scope: { kind: 'dm' } }),
    );
  });

  it('ToolLoopOrchestrator inserts step separators and runs final synthesis step on max iterations', async () => {
    let calls = 0;
    const llm: ILlmPort = {
      createInteraction: vi.fn(),
      deleteInteraction: vi.fn(),
      async *streamInteraction(params: LlmCreateParams): AsyncIterable<LlmStreamEvent> {
        calls += 1;
        if (params.tools && params.tools.length > 0) {
          yield { type: 'text_delta', text: `Step${calls}.` };
          yield { type: 'tool_call', call: { id: `c${calls}`, name: 'time_schedule', args: { action: 'now' } } };
          yield {
            type: 'completed',
            result: {
              interactionId: `i${calls}`,
              modelUsed: 'gemini-4-hydrogen',
              text: `Step${calls}.`,
              toolCalls: [{ id: `c${calls}`, name: 'time_schedule', args: { action: 'now' } }],
              citations: [],
              usage: { inputTokens: 1, cachedTokens: 0, thoughtTokens: 0, outputTokens: 1 },
            },
          };
          return;
        }
        yield { type: 'text_delta', text: 'Final summary.' };
        yield {
          type: 'completed',
          result: {
            interactionId: 'final',
            modelUsed: 'gemini-4-hydrogen',
            text: 'Final summary.',
            toolCalls: [],
            citations: [],
            usage: { inputTokens: 1, cachedTokens: 0, thoughtTokens: 0, outputTokens: 2 },
          },
        };
      },
    };

    const registry = new ToolRegistry().register(new TimeScheduleCapabilityPack({} as never));
    const loop = new ToolLoopOrchestrator(llm, registry);
    const res = await loop.run({
      systemInstruction: 'sys',
      initialInput: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
      enableUrlContext: false,
      enableGoogleSearch: false,
      streamHandle: { update: vi.fn(async () => undefined), finalize: vi.fn(), fail: vi.fn(), stopTyping: vi.fn() },
      toolContext: makeToolCtx(),
    });

    expect(res.finalText).toContain('Step1.\n\nStep2.');
    expect(res.finalText).toContain('Final summary.');
  });

  it('MongoKnowledgeSearchAdapter performs free lexical search without billing', async () => {
    const fakeCol = {
      find: () => ({
        limit: () => ({
          toArray: async () => [
            { _id: '1', storeName: 'default', text: 'Yunimi uses MongoDB for free knowledge search', sourceTitle: 'Docs' },
          ],
        }),
      }),
    };
    const fakeMongo = { getDb: () => ({ collection: () => fakeCol }) };
    const adapter = new MongoKnowledgeSearchAdapter(fakeMongo as never);
    const hits = await adapter.search('MongoDB knowledge search', 'default', 3);
    expect(hits.length).toBe(1);
    expect(hits[0]!.sourceTitle).toBe('Docs');
  });
});
