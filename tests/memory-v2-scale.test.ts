import { describe, expect, it, vi } from 'vitest';
import { LIMITS } from '../src/config/limits.config.js';
import { PromptAssembler } from '../src/core/conversation/prompt-assembler.js';
import { buildCentroidIndexAsync } from '../src/core/memory/centroid-index.js';
import type { MemoryConsolidator } from '../src/core/memory/consolidator.js';
import { EpisodicService } from '../src/core/memory/episodic.service.js';
import type { GuildMemoryService } from '../src/core/memory/guild-memory.service.js';
import { MemoryIngestQueue } from '../src/core/memory/ingest-queue.js';
import {
  MemoryCacheRegistry,
  type HotFactEntry,
} from '../src/core/memory/memory.caches.js';
import { MemoryService } from '../src/core/memory/memory.service.js';
import { defaultRelationship, type ProfileCardService } from '../src/core/memory/profile-card.service.js';
import { quantizeUnitVector, rankHotFacts } from '../src/core/memory/ranker.js';
import type { MemoryReconciler } from '../src/core/memory/reconciler.js';
import { MemorySessionBatcher } from '../src/core/memory/session-batcher.js';
import type {
  EpisodicSummaryDoc,
  IEmbeddingPort,
  IEpisodicRepository,
  IMemoryExtractorPort,
  IMemoryRepository,
  MemoryFact,
  MemoryQueueItem,
  UserMemoryProfile,
} from '../src/core/ports/memory.port.js';
import type { NormalizedMessage } from '../src/core/ports/transport.port.js';
import { MemoryWatchdogJob } from '../src/jobs/memory-watchdog.job.js';

function makeNormalizedMsg(): NormalizedMessage {
  return {
    messageId: 'm-1',
    channelId: 'ch-1',
    guildId: 'g-1',
    isDm: false,
    isOwnerGuild: true,
    authorId: 'u-1',
    authorName: 'Alex',
    authorUsername: 'alex',
    timestampIso: '2026-11-29T18:00:00.000Z',
    content: 'what were we debugging?',
    cleanContent: 'what were we debugging?',
    mentionedUserIds: [],
    liveRoles: [],
    forwards: [],
    media: [],
    skippedMediaCount: 0,
    mediaWarnings: [],
    detectedUrls: [],
    isDirectMention: true,
  };
}

function makeMockMemoryRepo(facts: MemoryFact[] = []): IMemoryRepository {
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

function makeSyntheticVector(seed: number, dim = 768): Float32Array {
  const vec = new Float32Array(dim);
  let norm = 0;
  for (let i = 0; i < dim; i++) {
    const val = Math.sin((seed + 1) * 13.37 + i * 0.17) + Math.cos((seed + 1) * 3.11 - i * 0.09);
    vec[i] = val;
    norm += val * val;
  }
  const inv = 1 / Math.sqrt(norm || 1);
  for (let i = 0; i < dim; i++) vec[i] = vec[i]! * inv;
  return vec;
}

describe('Yunimi Memory v2.1 & High-Scale Hardening', () => {
  it('returns lexical_fallback facts (non-empty) when embedQuery stalls past 250ms and hotIndex is cached', async () => {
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
      embedQuery: () => new Promise(() => undefined), // hangs forever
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
    const vec = makeSyntheticVector(7);
    const embedQuerySpy = vi.fn().mockResolvedValue(vec);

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

  it('transitions MemoryWatchdogJob normal -> warn -> high -> critical -> normal while keeping profileCard alive through warn and high', () => {
    let rss = 210;
    let p99 = 10;
    let degraded = false;

    const caches = new MemoryCacheRegistry();
    const profile: UserMemoryProfile = {
      _id: 'u-1',
      card: 'Prefers TypeScript and concise answers',
      relationship: defaultRelationship(new Date()),
      countsByKind: { preference: 1 },
      factsVersion: 1,
      builtAt: new Date(),
    };
    caches.profileCard.set('u-1', profile);
    caches.socialEdge.set('g1:u1:u2', {
      _id: 'g1:u1:u2',
      guildId: 'g1',
      users: ['u1', 'u2'],
      relationType: 'friends',
      sentiment: 0.8,
      summary: 'good friends',
      status: 'active',
      recentEvents: [],
      confidence: 0.9,
      lastMentionedAt: new Date(),
      updatedAt: new Date(),
    });
    caches.guildMember.set('g1:u1', {
      _id: 'g1:u1',
      guildId: 'g1',
      userId: 'u1',
      displayName: 'Alex',
      rolesSnapshot: ['Dev'],
      badges: [],
      serverFacts: ['Builds bots'],
      updatedAt: new Date(),
    });

    const fakeClient = {
      user: { id: 'bot-1' },
      channels: { cache: new Map() },
      guilds: { cache: new Map() },
      users: { cache: { sweep: () => 0 } },
    } as unknown as import('discord.js').Client;

    const watchdog = new MemoryWatchdogJob({
      discordClient: fakeClient,
      ownerGuildId: 'g-owner',
      flushNonEssentialCaches: () => undefined,
      flushAllOptionalCaches: () => undefined,
      onMediaUploadsPausedChange: () => undefined,
      onMemoryWarn: () => caches.shedTier1Warn(),
      onMemoryHigh: () => caches.shedTier2High(),
      onMemoryCritical: () => caches.shedTier3Critical(),
      onMemoryRecover: () => caches.restoreAll(),
      onDegradedModeChange: (d) => {
        degraded = d;
      },
      getRssMb: () => rss,
      getEventLoopP99Ms: () => p99,
    });

    // Normal
    expect(watchdog.checkOnce().state).toBe('normal');

    // Warn (260 MB): clears socialEdge, keeps profileCard
    rss = 265;
    expect(watchdog.checkOnce().state).toBe('warn');
    expect(caches.socialEdge.stats().entries).toBe(0);
    expect(caches.profileCard.get('u-1')).toBeDefined();

    // High (285 MB): clears guildMember, keeps profileCard
    rss = 290;
    expect(watchdog.checkOnce().state).toBe('high');
    expect(caches.guildMember.stats().entries).toBe(0);
    expect(caches.profileCard.get('u-1')).toBeDefined();

    // Critical (300 MB): shrinks profileCard to 25% (doesn't wipe hottest L0 card!)
    rss = 305;
    expect(watchdog.checkOnce().state).toBe('critical');
    expect(caches.profileCard.stats().maxBytes).toBe(
      Math.floor(LIMITS.MEMORY_V2.PROFILE_CARD_CAP_BYTES * 0.25),
    );
    expect(caches.profileCard.get('u-1')).toBeDefined();

    // Event-loop lag guard (> 80ms -> degraded; < 40ms -> recovered)
    p99 = 95;
    watchdog.checkOnce();
    expect(degraded).toBe(true);
    p99 = 25;
    rss = 215;
    expect(watchdog.checkOnce().state).toBe('normal');
    expect(degraded).toBe(false);
    expect(caches.profileCard.stats().maxBytes).toBe(LIMITS.MEMORY_V2.PROFILE_CARD_CAP_BYTES);
  });

  it('clusters 120 synthetic 768-d facts into 4..12 int8 centroids with >= 90% top-1 recall', async () => {
    // Generate 6 well-separated cluster centers with 20 noisy members each (120 facts)
    const centers = Array.from({ length: 6 }, (_, c) => makeSyntheticVector(c * 100));
    const facts: HotFactEntry[] = [];

    for (let i = 0; i < 120; i++) {
      const cIdx = i % 6;
      const base = centers[cIdx]!;
      const noise = makeSyntheticVector(1000 + i);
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

    // Deterministic PRNG for reproducible clustering test
    let rng = 42;
    const seededRandom = () => {
      rng = (rng * 1664525 + 1013904223) % 4294967296;
      return rng / 4294967296;
    };

    const centroidIndex = await buildCentroidIndexAsync(facts, seededRandom);
    expect(centroidIndex).not.toBeNull();
    expect(centroidIndex!.clusters.length).toBeGreaterThanOrEqual(4);
    expect(centroidIndex!.clusters.length).toBeLessThanOrEqual(12);

    // Evaluate top-1 recall across 20 queries against brute-force rankHotFacts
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
    const elapsed = Date.now() - start;

    expect(elapsed).toBeLessThan(150);
    expect(res.spilledTurns).toBe(4);
    expect(spilled.length).toBeGreaterThanOrEqual(4);
  });

  it('enforces checkNeverStore on episodic summaries, sets +10d expiresAt, and injects into PromptAssembler', async () => {
    const stored: EpisodicSummaryDoc[] = [];
    const episodicRepo: IEpisodicRepository = {
      insertEpisode: async (doc) => void stored.push(doc),
      findRecentByConversation: async (key, limit, now = new Date()) =>
        stored
          .filter((d) => d.conversationKey === key && d.expiresAt > now)
          .slice(0, limit),
    };

    const caches = new MemoryCacheRegistry();
    const episodicSvc = new EpisodicService(episodicRepo, caches);
    const now = new Date('2026-11-29T18:00:00.000Z');

    // Sensitive secret is rejected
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

    // Clean summary is stored with +10 day TTL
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

    // PromptAssembler injects [Recent Session Recap] cleanly
    const assembler = new PromptAssembler();
    const assembled = assembler.assemble({
      baseSystemPrompt: 'You are Yunimi.',
      recentMessages: [],
      currentMessage: makeNormalizedMsg(),
      mediaParts: [],
      userTimezone: 'UTC',
      episodicSummaries: [saved!],
    });
    expect(assembled.systemInstruction).toContain('[Recent Session Recap]');
    expect(assembled.systemInstruction).toContain('MongoDB Atlas vector search index');
  });
});
