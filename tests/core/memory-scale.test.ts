import { describe, expect, it, vi } from 'vitest';
import { LIMITS } from '../../src/config/limits.config.js';
import { PromptAssembler } from '../../src/core/conversation/prompt-assembler.js';
import { buildCentroidIndexAsync } from '../../src/core/memory/centroid-index.js';
import type { MemoryConsolidator } from '../../src/core/memory/consolidator.js';
import { EpisodicService } from '../../src/core/memory/episodic.service.js';
import type { GuildMemoryService } from '../../src/core/memory/guild-memory.service.js';
import { MemoryIngestQueue } from '../../src/core/memory/ingest-queue.js';
import {
  MemoryCacheRegistry,
  type HotFactEntry,
} from '../../src/core/memory/memory.caches.js';
import { MemoryService } from '../../src/core/memory/memory.service.js';
import type { ProfileCardService } from '../../src/core/memory/profile-card.service.js';
import { quantizeUnitVector, rankHotFacts } from '../../src/core/memory/ranker.js';
import type { MemoryReconciler } from '../../src/core/memory/reconciler.js';
import { MemorySessionBatcher } from '../../src/core/memory/session-batcher.js';
import type {
  EpisodicSummaryDoc,
  IEmbeddingPort,
  IEpisodicRepository,
  IMemoryExtractorPort,
  MemoryQueueItem,
} from '../../src/core/ports/memory.port.js';
import {
  makeMockMemoryRepo,
  makeNormalizedMessage,
  makeUnitVec,
} from '../helpers/fixtures.js';

describe('Memory v2.1 Scale Hardening (Timeout Fallback, LRU, K-Means++, Episodic, Safe Shutdown)', () => {
  it('returns lexical_fallback facts when embedQuery stalls past 250ms and hotIndex is cached', async () => {
    const caches = new MemoryCacheRegistry();
    caches.hotIndex.set('u-1', {
      userId: 'u-1',
      loadedAt: Date.now(),
      facts: [
        {
          _id: 'f-1',
          kind: 'project',
          text: 'Building a Discord bot in TypeScript with hexagonal architecture',
          scope: { kind: 'global' },
          importance: 0.9,
          lastAccessedAt: new Date(),
          embInt8: null,
        },
      ],
    });

    const slowEmbeddings: IEmbeddingPort = {
      model: 'gemini-embedding-2',
      dimensions: 768,
      embedQuery: () => new Promise(() => undefined),
      embedDocuments: async () => new Map(),
    };

    const svc = new MemoryService(
      makeMockMemoryRepo(),
      slowEmbeddings,
      caches,
      {} as MemoryReconciler,
    );

    const res = await svc.prefetch({
      ctx: { kind: 'guild', userId: 'u-1', guildId: 'g-1' },
      queryText: 'TypeScript Discord bot architecture',
      userMemoryEnabled: true,
      timeoutMs: 40,
    });

    expect(res.source).toBe('lexical_fallback');
    expect(res.deltaFacts.length).toBeGreaterThan(0);
    expect(res.deltaFacts[0]!.factId).toBe('f-1');
  });

  it('hits queryEmbedding LRU on repeated identical queries and invokes embedQuery only once', async () => {
    const caches = new MemoryCacheRegistry();
    const embedQuerySpy = vi.fn().mockResolvedValue(makeUnitVec(7));

    const embeddings: IEmbeddingPort = {
      model: 'gemini-embedding-2',
      dimensions: 768,
      embedQuery: embedQuerySpy,
      embedDocuments: async () => new Map(),
    };

    const svc = new MemoryService(
      makeMockMemoryRepo(),
      embeddings,
      caches,
      {} as MemoryReconciler,
    );

    const req = {
      ctx: { kind: 'guild' as const, userId: 'u-1', guildId: 'g-1' },
      queryText: '  Favorite   Programming Language  ',
      userMemoryEnabled: true,
    };

    await svc.prefetch(req);
    await svc.prefetch({ ...req, queryText: 'favorite programming language' });

    expect(embedQuerySpy).toHaveBeenCalledTimes(1);
    expect(caches.queryEmbedding.stats().entries).toBe(1);
  });

  it('clusters 120 synthetic 768-d facts into 4..12 int8 centroids with >= 90% top-1 recall', async () => {
    const centers = Array.from({ length: 6 }, (_, c) => makeUnitVec(c * 100));
    const facts: HotFactEntry[] = [];

    for (let i = 0; i < 120; i++) {
      const cIdx = i % 6;
      const base = centers[cIdx]!;
      const noise = makeUnitVec(1000 + i);
      const mixed = new Float32Array(768);
      for (let d = 0; d < 768; d++) {
        mixed[d] = base[d]! * 0.92 + noise[d]! * 0.08;
      }
      facts.push({
        _id: `f-${i}`,
        kind: 'other',
        text: `synthetic fact ${i} topic_${cIdx}`,
        scope: { kind: 'global' },
        importance: 0.7,
        lastAccessedAt: new Date(),
        embInt8: quantizeUnitVector(mixed),
      });
    }

    let rng = 42;
    const seededRandom = () => {
      rng = (rng * 1664525 + 1013904223) % 4294967296;
      return rng / 4294967296;
    };

    const centroidIndex = await buildCentroidIndexAsync(facts, seededRandom);
    expect(centroidIndex).not.toBeNull();
    expect(centroidIndex!.clusters.length).toBeGreaterThanOrEqual(4);
    expect(centroidIndex!.clusters.length).toBeLessThanOrEqual(12);

    let hits = 0;
    const totalQueries = 20;
    for (let q = 0; q < totalQueries; q++) {
      const targetFact = facts[q * 6]!;
      const qVec = targetFact.embInt8!;
      const bruteTop1 = rankHotFacts(facts, '', qVec, { finalLimit: 1 })[0]!.factId;
      const clusteredTop1 = rankHotFacts(facts, '', qVec, {
        finalLimit: 1,
        centroidIndex,
        indexFactPool: facts,
      })[0]!.factId;
      if (clusteredTop1 === bruteTop1) hits += 1;
    }

    expect(hits / totalQueries).toBeGreaterThanOrEqual(0.9);
  });

  it('spills unfinished turns to MongoDB memory_queue within < 150ms on deadline-bounded stop(50)', async () => {
    const spilled: MemoryQueueItem[] = [];
    const repo = makeMockMemoryRepo();
    repo.enqueueQueueBatch = vi.fn().mockImplementation(async (items: readonly MemoryQueueItem[]) => {
      spilled.push(...items);
    });

    const slowExtractor: IMemoryExtractorPort = {
      extractFromBatch: () =>
        new Promise((resolve) =>
          setTimeout(
            () =>
              resolve({
                userFacts: [],
                guildFacts: [],
                memberFacts: [],
                socialEdges: [],
              }),
            500,
          ),
        ),
      reconcileGrayZone: async () => [],
      buildUserProfileCard: async () => '',
      buildGuildCard: async () => '',
      consolidateFacts: async () => [],
    };

    const caches = new MemoryCacheRegistry();
    const ingestQueue = new MemoryIngestQueue(repo);
    const batcher = new MemorySessionBatcher(
      ingestQueue,
      repo,
      slowExtractor,
      {} as MemoryReconciler,
      {} as MemoryConsolidator,
      {} as ProfileCardService,
      {} as GuildMemoryService,
      caches,
    );

    for (let i = 0; i < 4; i++) {
      batcher.enqueueTurn({
        _id: `q-${i}`,
        userId: `u-${i}`,
        channelId: 'ch-1',
        messageId: `m-${i}`,
        authorDisplayName: `User${i}`,
        authorText: 'hello world',
        mentionedUserIds: [],
        recentSpeakerIds: [],
        liveRoles: [],
        userMemoryEnabled: true,
        serverMemoryEnabled: false,
        createdAt: new Date(),
      });
    }

    const start = Date.now();
    const res = await batcher.stop(50);
    expect(Date.now() - start).toBeLessThan(150);
    expect(res.spilledTurns).toBe(4);
    expect(spilled.length).toBeGreaterThanOrEqual(4);
  });

  it('enforces checkNeverStore on episodic summaries, sets +10d expiresAt, and injects into PromptAssembler', async () => {
    const stored: EpisodicSummaryDoc[] = [];
    const episodicRepo: IEpisodicRepository = {
      insertEpisode: async (doc) => void stored.push(doc),
      findRecentByConversation: async (key, limit, now = new Date()) =>
        stored.filter((d) => d.conversationKey === key && d.expiresAt > now).slice(0, limit),
    };

    const caches = new MemoryCacheRegistry();
    const episodicSvc = new EpisodicService(episodicRepo, caches);
    const now = new Date('2026-11-29T18:00:00.000Z');

    const blocked = await episodicSvc.recordEpisode({
      conversationKey: 'guild:g-1:channel:ch-1',
      userId: 'u-1',
      guildId: 'g-1',
      summary: 'User shared their password is supersecret123 during setup',
      topics: ['auth'],
      now,
    });
    expect(blocked).toBeNull();
    expect(stored).toHaveLength(0);

    const saved = await episodicSvc.recordEpisode({
      conversationKey: 'guild:g-1:channel:ch-1',
      userId: 'u-1',
      guildId: 'g-1',
      summary: 'Debugged MongoDB Atlas vector search index and tuned the 24 MB memory cap.',
      topics: ['mongodb', 'memory-v2'],
      now,
    });
    expect(saved).not.toBeNull();
    const diffDays = (saved!.expiresAt.getTime() - now.getTime()) / (24 * 60 * 60 * 1000);
    expect(diffDays).toBe(LIMITS.MEMORY_V2.EPISODIC_TTL_DAYS);

    const assembled = new PromptAssembler().assemble({
      baseSystemPrompt: 'You are Yunimi.',
      recentMessages: [],
      currentMessage: makeNormalizedMessage(),
      mediaParts: [],
      userTimezone: 'UTC',
      episodicSummaries: [saved!],
    });
    expect(assembled.systemInstruction).toBe('You are Yunimi.');
    const lastTurnText = assembled.turns[assembled.turns.length - 1]!.parts
      .map((p) => (p.type === 'text' ? p.text : ''))
      .join('\n');
    expect(lastTurnText).toContain('[Recent Session Recap]');
    expect(lastTurnText).toContain('MongoDB Atlas vector search index');
  });
});
