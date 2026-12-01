import { vi } from 'vitest';
import type { Client } from 'discord.js';
import { createEmptySideEffects, type ToolExecutionContext } from '../../src/core/agent/tools/tool.types.js';
import type { DiscordPermName, IDiscordActionsPort } from '../../src/core/ports/discord-actions.port.js';
import type { IFilesPort } from '../../src/core/ports/files.port.js';
import type { IMemoryRepository, MemoryFact } from '../../src/core/ports/memory.port.js';
import type { NormalizedMessage } from '../../src/core/ports/transport.port.js';

export function makeNormalizedMessage(overrides: Partial<NormalizedMessage> = {}): NormalizedMessage {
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

export function makeUnitVec(seed: number, dims = 768): Float32Array {
  const v = new Float32Array(dims);
  let norm = 0;
  for (let i = 0; i < dims; i++) {
    const val = Math.sin((seed + 1) * 13.37 + i * 0.17) + Math.cos((seed + 1) * 3.11 - i * 0.09);
    v[i] = val;
    norm += val * val;
  }
  const inv = 1 / Math.sqrt(norm || 1);
  for (let i = 0; i < dims; i++) v[i] = v[i]! * inv;
  return v;
}

export function makeToolContext(overrides: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  return {
    userId: 'u-1',
    guildId: 'g-100',
    channelId: 'ch-100',
    isDm: false,
    isOwnerGuild: true,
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
    currentMessage: makeNormalizedMessage(),
    recentMessages: [],
    sideEffects: createEmptySideEffects(),
    getLastBotMessage: () => undefined,
    urlContextActive: false,
    ...overrides,
  };
}

export function makeMockMemoryRepo(facts: MemoryFact[] = []): IMemoryRepository {
  return {
    insertFact: vi.fn().mockResolvedValue(undefined),
    updateFact: vi.fn().mockResolvedValue(undefined),
    findActiveHotFacts: vi.fn().mockResolvedValue(facts),
    findAllActiveFacts: vi.fn().mockResolvedValue(facts),
    findFactById: vi.fn().mockResolvedValue(null),
    vectorSearch: vi.fn().mockResolvedValue([]),
    lexicalSearch: vi.fn().mockResolvedValue([]),
    touchFacts: vi.fn().mockResolvedValue(undefined),
    batchTouchFacts: vi.fn().mockResolvedValue(undefined),
    countActiveFacts: vi.fn().mockResolvedValue(facts.length),
    markArchivedBatch: vi.fn().mockResolvedValue(undefined),
    deleteFact: vi.fn().mockResolvedValue(true),
    deleteAllForUser: vi.fn().mockResolvedValue(0),
    getProfile: vi.fn().mockResolvedValue(null),
    upsertProfile: vi.fn().mockResolvedValue(undefined),
    deleteProfile: vi.fn().mockResolvedValue(undefined),
    enqueueQueueBatch: vi.fn().mockResolvedValue(undefined),
    leaseQueueBatch: vi.fn().mockResolvedValue([]),
    ackQueueBatch: vi.fn().mockResolvedValue(undefined),
    appendAudit: vi.fn().mockResolvedValue(undefined),
  };
}

export function makeMockDiscordActions(): IDiscordActionsPort {
  return {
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
    fetchRecentTextMessages: vi.fn().mockResolvedValue({ ok: true, data: { channelName: 'gen', messages: [] } }),
    fetchTextMessagesAround: vi.fn().mockResolvedValue({
      ok: true,
      data: { channelName: 'gen', targetFound: true, aboveCount: 0, belowCount: 0, messages: [] },
    }),
  };
}

export function makeMockFiles(): IFilesPort {
  return {
    uploadFromUrl: vi.fn(),
    uploadTextBuffer: vi.fn().mockResolvedValue({
      uri: 'https://generativelanguage.googleapis.com/v1beta/files/txt-123',
      name: 'files/txt-123',
      mimeType: 'text/plain',
      sizeBytes: 256,
      state: 'ACTIVE',
    }),
    getFile: vi.fn(),
    deleteFile: vi.fn().mockResolvedValue(undefined),
    sweepCache: vi.fn().mockReturnValue(0),
    clearCache: vi.fn(),
    getCacheSize: vi.fn().mockReturnValue(0),
  };
}

export function makeFakeDiscordClient(): Client {
  return {
    user: { id: 'bot-1' },
    channels: { cache: new Map() },
    guilds: { cache: new Map() },
    users: { cache: { sweep: () => 0 } },
  } as unknown as Client;
}
