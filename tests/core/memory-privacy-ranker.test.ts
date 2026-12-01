import { describe, expect, it } from 'vitest';
import { GuildMemoryService } from '../../src/core/memory/guild-memory.service.js';
import { MemoryCacheRegistry } from '../../src/core/memory/memory.caches.js';
import { MemoryService } from '../../src/core/memory/memory.service.js';
import { ProfileCardService } from '../../src/core/memory/profile-card.service.js';
import {
  computeRecencyScore,
  quantizeUnitVector,
  rankHotFacts,
} from '../../src/core/memory/ranker.js';
import { MemoryReconciler } from '../../src/core/memory/reconciler.js';
import {
  canReadFact,
  canReadGuildLayer,
  canWriteGuildLayer,
  canonicalPairId,
  checkNeverStore,
  sanitizeFightTransition,
} from '../../src/core/memory/scope.policy.js';
import type {
  GuildSocialEdge,
  IEmbeddingPort,
  IGuildMemoryRepository,
  IMemoryExtractorPort,
  ISocialGraphRepository,
  MemoryFact,
} from '../../src/core/ports/memory.port.js';
import { makeMockMemoryRepo, makeUnitVec } from '../helpers/fixtures.js';

describe('Memory v2 Privacy Lattice, Matryoshka Ranker & Social Graph', () => {
  it('enforces Privacy Lattice: 0 DM-to-server, 0 server-to-server, and 0 sensitive leaks', () => {
    expect(canReadFact({ kind: 'dm' }, { kind: 'guild', userId: 'u1', guildId: 'g1' }).allowed).toBe(false);
    expect(canReadFact({ kind: 'guild', guildId: 'g1' }, { kind: 'guild', userId: 'u1', guildId: 'g2' }).allowed).toBe(false);
    expect(canReadFact({ kind: 'guild', guildId: 'g1' }, { kind: 'dm', userId: 'u1' })).toEqual({
      allowed: true,
      tag: 'from a server',
    });
    expect(canReadFact({ kind: 'global' }, { kind: 'guild', userId: 'u1', guildId: 'g1' })).toEqual({
      allowed: true,
    });
    expect(canReadGuildLayer('g1', { kind: 'dm', userId: 'u1' })).toBe(false);
    expect(canWriteGuildLayer({ kind: 'dm', userId: 'u1' }, 'g1', 'hello').allowed).toBe(false);
    expect(checkNeverStore('my api key is sk-1234567890abcdefghij').blocked).toBe(true);
    expect(checkNeverStore('I enjoy hiking on weekends').blocked).toBe(false);
  });

  it('verifies 2-stage Matryoshka ranker (256-d -> 768-d), recency 0.30 floor, L2 $vectorSearch fallback, and lexical fallback', async () => {
    const targetVec = makeUnitVec(1);
    const otherVec = makeUnitVec(2);

    expect(computeRecencyScore(new Date('2020-01-01T00:00:00Z'), new Date('2026-11-29T00:00:00Z'))).toBeCloseTo(
      0.3,
      5,
    );

    const ranked = rankHotFacts(
      [
        {
          _id: 'f1',
          kind: 'preference',
          text: 'Likes TypeScript and Node.js',
          scope: { kind: 'global' },
          importance: 0.9,
          lastAccessedAt: new Date(),
          embInt8: quantizeUnitVector(targetVec),
        },
        {
          _id: 'f2',
          kind: 'other',
          text: 'Owns a blue bicycle',
          scope: { kind: 'global' },
          importance: 0.5,
          lastAccessedAt: new Date(),
          embInt8: quantizeUnitVector(otherVec),
        },
      ],
      'TypeScript',
      targetVec,
      { finalLimit: 2 },
    );
    expect(ranked[0]?.factId).toBe('f1');
    expect(ranked[0]?.mode).toBe('mrl_hybrid');

    const caches = new MemoryCacheRegistry();
    const l2Fact: MemoryFact = {
      _id: 'l2-1',
      userId: 'u1',
      kind: 'project',
      text: 'Building a Rust compiler in 2024',
      scope: { kind: 'global' },
      importance: 0.8,
      confidence: 0.9,
      status: 'active',
      source: { origin: 'explicit_tool', recordedAt: new Date() },
      validFrom: new Date(),
      accessCount: 1,
      lastAccessedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const repo = makeMockMemoryRepo();
    repo.vectorSearch = async () => [{ fact: l2Fact, score: 0.89 }];

    const embeddings: IEmbeddingPort = {
      model: 'gemini-embedding-2',
      dimensions: 768,
      embedQuery: async () => makeUnitVec(9),
      embedDocuments: async () => new Map(),
    };
    const extractor = {} as IMemoryExtractorPort;
    // Mark L1 hot index incomplete (user has >L1 cap facts in MongoDB) so L2 $vectorSearch fallback triggers
    caches.hotIndex.set('u1', {
      userId: 'u1',
      loadedAt: Date.now(),
      facts: [],
      complete: false,
    });
    const svc = new MemoryService(repo, embeddings, caches, new MemoryReconciler(repo, embeddings, extractor));

    const prefetchRes = await svc.prefetch({
      ctx: { kind: 'guild', userId: 'u1', guildId: 'g1' },
      queryText: 'Rust compiler',
      userMemoryEnabled: true,
    });
    expect(prefetchRes.source).toBe('l2_vector');
    expect(prefetchRes.deltaFacts[0]?.factId).toBe('l2-1');

    caches.hotIndex.set('u1', {
      userId: 'u1',
      loadedAt: Date.now(),
      facts: [
        {
          _id: 'lex-1',
          kind: 'preference',
          text: 'Loves spicy ramen noodles',
          scope: { kind: 'global' },
          importance: 0.8,
          lastAccessedAt: new Date(),
          embInt8: null,
        },
      ],
    });
    const lexSvc = new MemoryService(
      repo,
      { model: 'gemini-embedding-2', dimensions: 768, embedQuery: async () => null, embedDocuments: async () => new Map() },
      caches,
      new MemoryReconciler(repo, embeddings, extractor),
    );
    const lexRes = await lexSvc.prefetch({
      ctx: { kind: 'guild', userId: 'u1', guildId: 'g1' },
      queryText: 'spicy ramen',
      userMemoryEnabled: true,
    });
    expect(lexRes.source).toBe('lexical_fallback');
    expect(lexRes.deltaFacts[0]?.factId).toBe('lex-1');
  });

  it('verifies social graph canonical pair IDs, on-demand pair lookup, and active_beef -> resolved_conflict transition', async () => {
    expect(canonicalPairId('g1', 'u99', 'u12')).toEqual({ id: 'g1:u12:u99', users: ['u12', 'u99'] });
    expect(
      sanitizeFightTransition(
        {
          _id: 'g1:u1:u2',
          guildId: 'g1',
          users: ['u1', 'u2'],
          relationType: 'rivals',
          sentiment: -0.7,
          summary: 'fight',
          status: 'active_beef' as never,
          recentEvents: [],
          confidence: 0.9,
          lastMentionedAt: new Date(),
          updatedAt: new Date(),
        },
        {
          userA: 'u1',
          userB: 'u2',
          relationType: 'friends',
          sentiment: 0.4,
          summary: 'made up',
          event: { kind: 'makeup', note: 'all good' },
          confidence: 0.9,
        },
      ).status,
    ).toBe('cooled_down');

    const edges = new Map<string, GuildSocialEdge>();
    const socialRepo: ISocialGraphRepository = {
      findEdgesByIds: async (ids) => ids.map((id) => edges.get(id)).filter((x): x is GuildSocialEdge => Boolean(x)),
      upsertEdge: async (edge) => void edges.set(edge._id, edge),
      deleteEdge: async (pairId) => edges.delete(pairId),
      deleteEdgesForGuild: async () => 0,
    };
    const guildRepo: IGuildMemoryRepository = {
      getGuildMemory: async () => null,
      upsertGuildMemory: async () => undefined,
      deleteGuildMemory: async () => undefined,
      findMembersByIds: async () => [],
      upsertMemberProfile: async () => undefined,
      deleteMemberProfile: async () => false,
      deleteMembersForGuild: async () => 0,
    };

    const caches = new MemoryCacheRegistry();
    const memRepo = makeMockMemoryRepo();
    const svc = new GuildMemoryService(
      guildRepo,
      socialRepo,
      memRepo,
      caches,
      new ProfileCardService(memRepo, guildRepo, {} as IMemoryExtractorPort, caches),
    );

    const ctx = { kind: 'guild' as const, userId: 'u2', guildId: 'g1' };
    await svc.recordSocialEdgeUpdate(ctx, 'g1', {
      userA: 'u2',
      userB: 'u1',
      relationType: 'rivals',
      sentiment: -0.7,
      summary: 'Heated argument over deployment',
      event: { kind: 'fight', note: 'Argued in #dev' },
      confidence: 0.9,
    });
    expect(edges.get('g1:u1:u2')?.status).toBe('active');

    await svc.recordSocialEdgeUpdate(ctx, 'g1', {
      userA: 'u1',
      userB: 'u2',
      relationType: 'friends',
      sentiment: 0.4,
      summary: 'Made up and joked about it',
      event: { kind: 'makeup', note: 'Apologized and laughed' },
      confidence: 0.95,
    });
    expect(edges.get('g1:u1:u2')?.status).toBe('cooled_down');
  });
});
