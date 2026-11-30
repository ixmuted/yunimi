import { describe, expect, it, vi } from 'vitest';
import { PromptAssembler } from '../../src/core/conversation/prompt-assembler.js';
import { createMemoryDeadline } from '../../src/core/memory/deadline.js';
import { EpisodicService } from '../../src/core/memory/episodic.service.js';
import { GuildMemoryService } from '../../src/core/memory/guild-memory.service.js';
import { MemoryCacheRegistry } from '../../src/core/memory/memory.caches.js';
import { MemoryService } from '../../src/core/memory/memory.service.js';
import {
  buildContextDigest,
  clampExtractedScope,
  isTrivialQueryText,
  removeFactFromHotIndex,
  upsertFactInHotIndex,
} from '../../src/core/memory/partitioned-hot-index.js';
import { PostReplyQueue } from '../../src/core/memory/post-reply-queue.js';
import { ProfileCardService } from '../../src/core/memory/profile-card.service.js';
import { MemoryReconciler } from '../../src/core/memory/reconciler.js';
import { buildConversationKey } from '../../src/core/pipeline/message-orchestrator.js';
import { EffectiveSettingsService } from '../../src/core/settings/effective-settings.service.js';
import type {
  IEmbeddingPort,
  IGuildMemoryRepository,
  IMemoryExtractorPort,
  IMemoryRepository,
  MemoryFact,
  UserMemoryProfile,
} from '../../src/core/ports/memory.port.js';

describe('Memory v2.2 Unification, Scope Safety & Optimization', () => {
  it('enforces deterministic scope clamping on auto-extracted facts', () => {
    expect(clampExtractedScope({ kind: 'global' }, undefined)).toEqual({ kind: 'dm' });
    expect(clampExtractedScope({ kind: 'guild', guildId: 'g-other' }, undefined)).toEqual({
      kind: 'dm',
    });
    expect(clampExtractedScope({ kind: 'dm' }, 'g-1')).toEqual({ kind: 'guild', guildId: 'g-1' });
    expect(clampExtractedScope({ kind: 'guild', guildId: 'g-other' }, 'g-1')).toEqual({
      kind: 'guild',
      guildId: 'g-1',
    });
    expect(clampExtractedScope({ kind: 'global' }, 'g-1')).toEqual({ kind: 'global' });
  });

  it('prevents server-X facts from leaking into persisted profile.card or server-Z contextDigest', async () => {
    const now = new Date();
    const facts: MemoryFact[] = [
      {
        _id: 'f-global',
        userId: 'u1',
        kind: 'preference',
        text: 'Prefers TypeScript',
        scope: { kind: 'global' },
        importance: 0.8,
        confidence: 0.9,
        status: 'active',
        source: { origin: 'auto_extract', recordedAt: now },
        validFrom: now,
        accessCount: 1,
        lastAccessedAt: now,
        createdAt: now,
        updatedAt: now,
      },
      {
        _id: 'f-guild-x',
        userId: 'u1',
        kind: 'event',
        text: 'Secret server X internal drama',
        scope: { kind: 'guild', guildId: 'guild-X' },
        importance: 0.95,
        confidence: 0.9,
        status: 'active',
        source: { origin: 'auto_extract', recordedAt: now },
        validFrom: now,
        accessCount: 1,
        lastAccessedAt: now,
        createdAt: now,
        updatedAt: now,
      },
    ];

    const buildUserProfileCard = vi.fn(async (inputFacts: readonly MemoryFact[]) =>
      inputFacts.map((f) => f.text).join('; '),
    );
    const repo = {
      getProfile: vi.fn(async () => null),
      findAllActiveFacts: vi.fn(async () => facts),
      upsertProfile: vi.fn(async () => undefined),
    } as unknown as IMemoryRepository;
    const guildRepo = {} as IGuildMemoryRepository;
    const extractor = { buildUserProfileCard } as unknown as IMemoryExtractorPort;
    const caches = new MemoryCacheRegistry();

    const cardSvc = new ProfileCardService(repo, guildRepo, extractor, caches);
    const profile = await cardSvc.rebuildUserProfile('u1', undefined, 1, {
      factsChangedCount: 3,
      forceCardRebuild: true,
    });

    expect(profile.card).toContain('Prefers TypeScript');
    expect(profile.card).not.toContain('Secret server X');

    // Context digest in guild-Z must also exclude guild-X fact
    const digestZ = buildContextDigest(
      facts.map((f) => ({
        _id: f._id,
        kind: f.kind,
        text: f.text,
        scope: f.scope,
        importance: f.importance,
        lastAccessedAt: f.lastAccessedAt,
        embInt8: null,
      })),
      { kind: 'guild', userId: 'u1', guildId: 'guild-Z' },
      new Set(),
    );
    expect(digestZ.some((d) => d.text.includes('Secret server X'))).toBe(false);
    expect(digestZ.some((d) => d.text.includes('Prefers TypeScript'))).toBe(true);
  });

  it('skips card LLM rebuild when factsChangedCount === 0 while updating relationship stats', async () => {
    const now = new Date();
    const existing: UserMemoryProfile = {
      _id: 'u1',
      card: '- Prefers TypeScript',
      relationship: {
        bondStage: 'acquaintance',
        vibe: 'chill',
        insideJokes: [],
        milestones: [],
        stats: { totalTurns: 5, firstMetAt: now, lastSeenAt: now },
      },
      countsByKind: { preference: 1 },
      factsVersion: 2,
      builtAt: now,
    };

    const buildUserProfileCard = vi.fn(async () => 'SHOULD NOT RUN');
    const repo = {
      getProfile: vi.fn(async () => existing),
      findAllActiveFacts: vi.fn(async () => []),
      upsertProfile: vi.fn(async () => undefined),
    } as unknown as IMemoryRepository;

    const cardSvc = new ProfileCardService(
      repo,
      {} as IGuildMemoryRepository,
      { buildUserProfileCard } as unknown as IMemoryExtractorPort,
      new MemoryCacheRegistry(),
    );

    const updated = await cardSvc.rebuildUserProfile('u1', undefined, 3, {
      factsChangedCount: 0,
    });
    expect(buildUserProfileCard).not.toHaveBeenCalled();
    expect(updated.relationship.stats.totalTurns).toBe(8);
  });

  it('normalizes drifted user/server memory flags without implicitly enabling memory', async () => {
    const settingsSvc = new EffectiveSettingsService(
      {
        getById: async () => ({
          userId: 'u1',
          schemaVersion: 2,
          timezone: 'UTC',
          responseFormat: 'text',
          continuousReply: false,
          crossContextEnabled: true, // drifted true
          memoryEnabled: false, // source of truth: false
          memoryIncludeSensitive: false,
          memoryShowFooter: true,
          memoryVersion: 1,
          customPersonality: null,
          updatedAt: new Date(),
        }),
        upsert: async () => {
          throw new Error('unused');
        },
      },
      {
        getById: async () => ({
          guildId: 'g1',
          schemaVersion: 2,
          serverOverride: false,
          responseFormat: 'text',
          allowedChannels: [],
          continuousChannels: [],
          dailyQuotaLimit: 1000,
          memoryAllowed: true,
          serverMemoryEnabled: false, // source of truth: false
          serverChatHistory: true, // drifted true
          customPersonality: null,
          updatedAt: new Date(),
        }),
        upsert: async () => {
          throw new Error('unused');
        },
      },
    );

    const eff = await settingsSvc.resolveEffectiveSettings('u1', 'g1');
    expect(eff.memoryEnabled).toBe(false);
    expect(eff.crossContextEnabled).toBe(false);
    expect(eff.serverMemoryEnabled).toBe(false);
    expect(eff.serverChatHistory).toBe(false);

    // 2x2 conversation key matrix
    expect(buildConversationKey('g1', 'c1', 'u1', true, true)).toBe('guild:g1:shared');
    expect(buildConversationKey('g1', 'c1', 'u1', false, true)).toBe('user:u1');
    expect(buildConversationKey('g1', 'c1', 'u1', false, false)).toBe('guild:g1:channel:c1');
    expect(buildConversationKey(null, 'c1', 'u1', false, true)).toBe('user:u1');
    expect(buildConversationKey(null, 'c1', 'u1', false, false)).toBe('dm:u1');
  });

  it('enforces shared deadline on slow repos and never blocks past budget', async () => {
    const deadline = createMemoryDeadline(60);
    const slow = new Promise<string>((resolve) => setTimeout(() => resolve('late'), 400));
    const t0 = Date.now();
    const res = await deadline.race(slow, () => 'fallback');
    expect(res).toBe('fallback');
    expect(Date.now() - t0).toBeLessThan(200);
    expect(deadline.didExpire).toBe(true);
  });

  it('updates HotUserIndex in-place without invalidating cache and detects trivial queries', () => {
    const now = new Date();
    const base = { userId: 'u1', facts: [], loadedAt: Date.now(), complete: true };
    const f1: MemoryFact = {
      _id: 'f1',
      userId: 'u1',
      kind: 'preference',
      text: 'Likes matcha',
      scope: { kind: 'global' },
      importance: 0.9,
      confidence: 1,
      status: 'active',
      source: { origin: 'explicit_tool', recordedAt: now },
      validFrom: now,
      accessCount: 0,
      lastAccessedAt: now,
      createdAt: now,
      updatedAt: now,
    };
    const afterAdd = upsertFactInHotIndex(base, f1, 100);
    expect(afterAdd.facts).toHaveLength(1);
    expect(afterAdd.complete).toBe(true);

    const afterRemove = removeFactFromHotIndex(afterAdd, new Set(['f1']));
    expect(afterRemove.facts).toHaveLength(0);

    expect(isTrivialQueryText('ok')).toBe(true);
    expect(isTrivialQueryText('lol')).toBe(true);
    expect(isTrivialQueryText('what programming language do I use?')).toBe(false);
  });

  it('handles PostReplyQueue failures without throwing', async () => {
    const q = new PostReplyQueue(10, 2);
    q.enqueue('boom', async () => {
      throw new Error('simulated mongo write failure');
    });
    await q.drain(500);
    expect(q.pendingCount).toBe(0);
    expect(q.activeCount).toBe(0);
  });
});
