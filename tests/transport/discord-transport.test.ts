import type { Client, Message } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';
import { parseOwnerGuildIds, parseOwnerUserIds } from '../../src/config/env.schema.js';
import {
  clearSettingsUiTimers,
  renderMainSettingsHub,
  renderServerSettingsPage,
  renderUserSettingsPage,
  sweepSettingsUiCaches,
} from '../../src/transport/discord/components/settings-v2.ui.js';
import { DailyQuotaService } from '../../src/core/quota/daily-quota.service.js';
import { EffectiveSettingsService } from '../../src/core/settings/effective-settings.service.js';
import { GuildCapabilityGate } from '../../src/transport/discord/ingestion/guild-capability.gate.js';
import { DiscordStreamPresenter } from '../../src/transport/discord/presenters/stream-presenter.js';

describe('Discord transport: GuildCapabilityGate, StreamPresenter & Settings UI', () => {
  it('supports single and comma-separated multi-owner guild IDs', () => {
    const ids = parseOwnerGuildIds('111, 222 , 333');
    expect(ids.size).toBe(3);

    const gate = new GuildCapabilityGate(ids);
    expect(gate.evaluate('111').allowMedia).toBe(true);
    expect(gate.evaluate('222').isOwnerGuild).toBe(true);
    expect(gate.evaluate('999').allowMedia).toBe(false);
    expect(gate.evaluate(null).isOwnerGuild).toBe(false);
  });

  it('detects media-only messages accurately on non-owner servers', () => {
    const gate = new GuildCapabilityGate('owner-1');
    const makeMsg = (attachments: number, stickers: number) =>
      ({ attachments: { size: attachments }, stickers: { size: stickers } }) as unknown as Message;

    expect(gate.isMediaOnlyWithoutText(makeMsg(1, 0), '', false)).toBe(true);
    expect(gate.isMediaOnlyWithoutText(makeMsg(0, 1), '', false)).toBe(true);
    expect(gate.isMediaOnlyWithoutText(makeMsg(0, 0), '<:pepe:123456789012345678>', false)).toBe(true);
    expect(gate.isMediaOnlyWithoutText(makeMsg(0, 0), 'https://tenor.com/view/cat-gif-123', false)).toBe(true);
    expect(gate.isMediaOnlyWithoutText(makeMsg(1, 0), 'explain this', false)).toBe(false);
    expect(gate.isMediaOnlyWithoutText(makeMsg(1, 0), '', true)).toBe(false);
  });

  it('omits reply arrow when target message is still the channel latest message, and attaches it when newer messages exist', async () => {
    const sentPayloads: Record<string, unknown>[] = [];
    const mockChannel = {
      id: 'ch-1',
      lastMessageId: 'msg-1',
      isSendable: () => true,
      sendTyping: vi.fn(async () => undefined),
      send: vi.fn(async (payload: Record<string, unknown>) => {
        sentPayloads.push(payload);
        return { id: `bot-${sentPayloads.length}` };
      }),
    };
    const mockClient = {
      channels: { cache: new Map([['ch-1', mockChannel]]), fetch: vi.fn(async () => mockChannel) },
    } as unknown as Client;

    const presenter = new DiscordStreamPresenter(mockClient);
    const baseMsg = {
      messageId: 'msg-1',
      channelId: 'ch-1',
      guildId: 'g-1',
      isDm: false,
      isOwnerGuild: false,
      authorId: 'u-1',
      authorName: 'Alice',
      authorUsername: 'alice',
      timestampIso: new Date().toISOString(),
      content: 'hi',
      cleanContent: 'hi',
      mentionedUserIds: [],
      liveRoles: [],
      forwards: [],
      media: [],
      skippedMediaCount: 0,
      mediaWarnings: [],
      detectedUrls: [],
      isDirectMention: false,
    };

    // Case 1: msg-1 is still latest -> NO reply arrow
    const h1 = await presenter.startStreamReply(baseMsg, 'text');
    await h1.finalize('hey');
    expect(sentPayloads[0]?.['reply']).toBeUndefined();

    // Case 2: someone else messaged (lastMessageId changed) -> reply arrow attached
    mockChannel.lastMessageId = 'msg-2';
    const h2 = await presenter.startStreamReply(baseMsg, 'text');
    await h2.finalize('hey again');
    expect(sentPayloads[1]?.['reply']).toEqual({
      messageReference: 'msg-1',
      failIfNotExists: false,
    });
  });

  it('renders main Settings Hub and sweeps settings UI caches cleanly', () => {
    const userOnly = renderMainSettingsHub(false).toJSON();
    const withServer = renderMainSettingsHub(true).toJSON();
    expect(JSON.stringify(userOnly)).toContain('User Settings');
    expect(JSON.stringify(userOnly)).not.toContain('Server Settings');
    expect(JSON.stringify(withServer)).toContain('Server Settings');
    expect(sweepSettingsUiCaches()).toBeGreaterThanOrEqual(0);
    clearSettingsUiTimers();
  });

  it('hides memory and locks Fast Mode in /settings for non-owner servers and DMs, while keeping them for owner server', async () => {
    const deps = {
      settingsService: new EffectiveSettingsService(
        { getById: async () => null, upsert: vi.fn() },
        { getById: async () => null, upsert: vi.fn() },
      ),
      quotaService: new DailyQuotaService(
        { getDailyUsage: async () => null, getMonthlySpendUsd: async () => 0, bulkIncrementUsage: async () => undefined },
        { enqueue: () => undefined, flush: async () => undefined, start: () => undefined, stop: async () => undefined },
      ),
      conversationRepo: {
        getRecent: async () => [],
        append: async () => undefined,
        clear: async () => undefined,
        clearByPrefix: async () => 0,
      },
      ownerGuildIds: new Set(['owner-guild']),
    };

    const nonOwnerUserP1 = JSON.stringify((await renderUserSettingsPage(1, 'u1', 'other-guild', deps)).toJSON());
    const nonOwnerUserP2 = JSON.stringify((await renderUserSettingsPage(2, 'u1', 'other-guild', deps)).toJSON());
    const nonOwnerServerP1 = JSON.stringify((await renderServerSettingsPage(1, 'other-guild', 'ch1', 'u1', deps)).toJSON());
    const nonOwnerServerP2 = JSON.stringify((await renderServerSettingsPage(2, 'other-guild', 'ch1', 'u1', deps)).toJSON());

    expect(nonOwnerUserP1).toContain('Always enabled (fast mode only)');
    expect(nonOwnerUserP2).not.toContain('View Memory');
    expect(nonOwnerUserP2).not.toContain('Saved facts');
    expect(nonOwnerServerP1).toContain('Always enabled (fast mode only)');
    expect(nonOwnerServerP2).not.toContain('Server Memory');
    expect(nonOwnerServerP2).not.toContain('View Memory');

    const ownerUserP2 = JSON.stringify((await renderUserSettingsPage(2, 'u1', 'owner-guild', deps)).toJSON());
    const ownerServerP2 = JSON.stringify((await renderServerSettingsPage(2, 'owner-guild', 'ch1', 'u1', deps)).toJSON());
    expect(ownerUserP2).toContain('View Memory');
    expect(ownerServerP2).toContain('Server Memory');
  });

  it('allows comma-separated OWNER_USER_IDs to access user memory and Fast Mode toggle in DMs and non-owner servers', async () => {
    const ownerUsers = parseOwnerUserIds('owner-u1, owner-u2');
    expect(ownerUsers.size).toBe(2);
    expect(ownerUsers.has('owner-u2')).toBe(true);

    const deps = {
      settingsService: new EffectiveSettingsService(
        { getById: async () => null, upsert: vi.fn() },
        { getById: async () => null, upsert: vi.fn() },
      ),
      quotaService: new DailyQuotaService(
        { getDailyUsage: async () => null, getMonthlySpendUsd: async () => 0, bulkIncrementUsage: async () => undefined },
        { enqueue: () => undefined, flush: async () => undefined, start: () => undefined, stop: async () => undefined },
      ),
      conversationRepo: {
        getRecent: async () => [],
        append: async () => undefined,
        clear: async () => undefined,
        clearByPrefix: async () => 0,
      },
      ownerGuildIds: new Set(['owner-guild']),
      ownerUserIds: ownerUsers,
    };

    const ownerDmUserP1 = JSON.stringify((await renderUserSettingsPage(1, 'owner-u1', null, deps)).toJSON());
    const ownerDmUserP2 = JSON.stringify((await renderUserSettingsPage(2, 'owner-u1', null, deps)).toJSON());
    const regularDmUserP1 = JSON.stringify((await renderUserSettingsPage(1, 'regular-u', null, deps)).toJSON());
    const regularDmUserP2 = JSON.stringify((await renderUserSettingsPage(2, 'regular-u', null, deps)).toJSON());

    expect(ownerDmUserP1).not.toContain('Always enabled (fast mode only)');
    expect(ownerDmUserP2).toContain('View Memory');
    expect(regularDmUserP1).toContain('Always enabled (fast mode only)');
    expect(regularDmUserP2).not.toContain('View Memory');
  });

  it('renders Custom Key button and masks saved Groq/Gemini keys (showing Global when cleared)', async () => {
    let savedGroq: string | null = 'gsk_secret_9876';
    const savedGemini: string | null = null;
    const deps = {
      settingsService: new EffectiveSettingsService(
        {
          getById: async (id) => ({
            userId: id,
            schemaVersion: 2,
            timezone: 'UTC',
            responseFormat: 'text',
            continuousReply: false,
            memoryEnabled: false,
            memoryIncludeSensitive: false,
            memoryShowFooter: true,
            memoryVersion: 0,
            customGroqApiKey: savedGroq,
            customGeminiApiKey: savedGemini,
            fastMode: true,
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
      conversationRepo: {
        getRecent: async () => [],
        append: async () => undefined,
        clear: async () => undefined,
        clearByPrefix: async () => 0,
      },
      ownerGuildIds: new Set(['owner-guild']),
    };

    const withKey = JSON.stringify((await renderUserSettingsPage(1, 'u1', null, deps)).toJSON());
    expect(withKey).toContain('Custom Key');
    expect(withKey).toContain('Groq (...9876)');
    expect(withKey).not.toContain('gsk_secret_9876');

    savedGroq = null;
    deps.settingsService.clearCaches();
    const cleared = JSON.stringify((await renderUserSettingsPage(1, 'u1', null, deps)).toJSON());
    expect(cleared).toContain('Key: `Global`');
  });
});
