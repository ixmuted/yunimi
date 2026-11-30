import type { Client, Message } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';
import { parseOwnerGuildIds } from '../../src/config/env.schema.js';
import {
  clearSettingsUiTimers,
  renderMainSettingsHub,
  sweepSettingsUiCaches,
} from '../../src/transport/discord/components/settings-v2.ui.js';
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
});
