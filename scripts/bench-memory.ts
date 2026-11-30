/**
 * Standalone synthetic memory benchmark harness (zero network, mocked latency):
 * - 1,000 synthetic users across 6 servers, 3 scope kinds (global, dm, guild)
 * - Mixed fact counts (10-40 typical, 120+ power users), ~150 active users
 * - Injected latencies: Mongo 40-80 ms, Embedding 120-250 ms
 * - Measures p50/p95/p99 warm & cold latency, CPU ms/turn, L2 rate, Mongo reads/turn, RSS, churn
 *
 * Run via: npm run build && node dist/scripts/bench-memory.js
 */
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { MemoryCacheRegistry } from '../src/core/memory/memory.caches.js';
import { MemoryService } from '../src/core/memory/memory.service.js';
import { GuildMemoryService } from '../src/core/memory/guild-memory.service.js';
import { EpisodicService } from '../src/core/memory/episodic.service.js';
import { ProfileCardService } from '../src/core/memory/profile-card.service.js';
import { MemoryReconciler } from '../src/core/memory/reconciler.js';
import { createMemoryDeadline } from '../src/core/memory/deadline.js';
import type {
  IEmbeddingPort,
  IGuildMemoryRepository,
  IMemoryExtractorPort,
  IMemoryRepository,
  ISocialGraphRepository,
  IEpisodicRepository,
  MemoryContext,
  MemoryFact,
  UserMemoryProfile,
  GuildMemoryDoc,
  GuildMemberProfile,
  GuildSocialEdge,
  EpisodicSummaryDoc,
} from '../src/core/ports/memory.port.js';

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const randBetween = (min: number, max: number) => min + Math.random() * (max - min);

function makeUnitVec(seed: number, dim = 768): number[] {
  const out = new Array<number>(dim);
  let norm = 0;
  let s = seed >>> 0;
  for (let i = 0; i < dim; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    const v = ((s & 0xffff) / 0x8000) - 1;
    out[i] = v;
    norm += v * v;
  }
  const inv = 1 / Math.sqrt(norm || 1);
  for (let i = 0; i < dim; i++) out[i] = out[i]! * inv;
  return out;
}

function pct(arr: number[], p: number): number {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Math.round((sorted[idx] ?? 0) * 100) / 100;
}

async function runBenchmark() {
  const TOTAL_USERS = 1000;
  const ACTIVE_USERS = 150;
  const GUILDS = ['g1', 'g2', 'g3', 'g4', 'g5', 'g6'];
  const TURNS = 240;

  let mongoReads = 0;
  let l2Calls = 0;
  let embedCalls = 0;

  const factsByUser = new Map<string, MemoryFact[]>();
  const profilesByUser = new Map<string, UserMemoryProfile>();
  const guildDocs = new Map<string, GuildMemoryDoc>();
  const memberDocs = new Map<string, GuildMemberProfile>();
  const edgeDocs = new Map<string, GuildSocialEdge>();
  const episodicDocs = new Map<string, EpisodicSummaryDoc[]>();

  const now = new Date();
  for (const g of GUILDS) {
    guildDocs.set(g, {
      _id: g,
      card: `Server ${g}: chill gaming and coding hangout.`,
      facts: [{ id: 'f1', text: `Weekly hangout on Fridays in ${g}`, category: 'event', addedBy: 'u0', updatedAt: now }],
      version: 1,
      updatedAt: now,
    });
  }

  // Generate 1,000 synthetic users
  for (let u = 0; u < TOTAL_USERS; u++) {
    const userId = `u${u}`;
    const factCount = u % 20 === 0 ? 120 : 12 + (u % 28);
    const facts: MemoryFact[] = [];
    for (let f = 0; f < factCount; f++) {
      const scopeKind = f % 3 === 0 ? 'global' : f % 3 === 1 ? 'guild' : 'dm';
      const gId = GUILDS[(u + f) % GUILDS.length]!;
      facts.push({
        _id: `${userId}-f${f}`,
        userId,
        kind: f % 2 === 0 ? 'preference' : 'project',
        text: `User ${u} prefers topic_${f % 15} and works on project_${f % 10}`,
        scope: scopeKind === 'guild' ? { kind: 'guild', guildId: gId } : { kind: scopeKind },
        importance: 0.4 + (f % 6) * 0.1,
        confidence: 0.9,
        status: 'active',
        emb: { model: 'gemini-embedding-2', dim: 768, v: makeUnitVec(u * 1000 + f) },
        source: { origin: 'auto_extract', recordedAt: now },
        validFrom: now,
        accessCount: 1,
        lastAccessedAt: now,
        createdAt: now,
        updatedAt: now,
      });
    }
    factsByUser.set(userId, facts);
    profilesByUser.set(userId, {
      _id: userId,
      card: `- Likes topic_${u % 10}\n- Building project_${u % 5}`,
      relationship: {
        bondStage: 'regular',
        vibe: 'chill',
        insideJokes: ['secret dm joke'],
        milestones: [],
        stats: { totalTurns: 20, firstMetAt: now, lastSeenAt: now },
      },
      countsByKind: { preference: Math.ceil(factCount / 2), project: Math.floor(factCount / 2) },
      factsVersion: 1,
      builtAt: now,
    });
  }

  const mockMemoryRepo: IMemoryRepository = {
    async findActiveHotFacts(userId, limit) {
      mongoReads += 1;
      await delay(randBetween(40, 80));
      return (factsByUser.get(userId) ?? []).slice(0, limit);
    },
    async findAllActiveFacts(userId) {
      mongoReads += 1;
      await delay(randBetween(40, 80));
      return factsByUser.get(userId) ?? [];
    },
    async findFactById(userId, factId) {
      mongoReads += 1;
      return (factsByUser.get(userId) ?? []).find((f) => f._id === factId) ?? null;
    },
    async vectorSearch(params) {
      mongoReads += 1;
      l2Calls += 1;
      await delay(randBetween(45, 85));
      const all = factsByUser.get(params.filter.userId) ?? [];
      return all.slice(0, params.limit).map((fact) => ({ fact, score: 0.62 }));
    },
    async insertFact(fact) {
      const list = factsByUser.get(fact.userId) ?? [];
      list.unshift(fact);
      factsByUser.set(fact.userId, list);
    },
    async updateFact() {},
    async lexicalSearch() { return []; },
    async deleteFact() { return true; },
    async deleteAllForUser() { return 0; },
    async markArchivedBatch() {},
    async touchFacts() {},
    async countActiveFacts(userId) { return (factsByUser.get(userId) ?? []).length; },
    async getProfile(userId) {
      mongoReads += 1;
      await delay(randBetween(35, 65));
      return profilesByUser.get(userId) ?? null;
    },
    async upsertProfile(p) { profilesByUser.set(p._id, p); },
    async deleteProfile(userId) { profilesByUser.delete(userId); },
    async appendAudit() {},
    async enqueueQueueBatch() {},
    async leaseQueueBatch() { return []; },
    async ackQueueBatch() {},
  };

  const mockGuildRepo: IGuildMemoryRepository = {
    async getGuildMemory(gid) {
      mongoReads += 1;
      await delay(randBetween(35, 65));
      return guildDocs.get(gid) ?? null;
    },
    async upsertGuildMemory(d) { guildDocs.set(d._id, d); },
    async deleteGuildMemory(gid) { guildDocs.delete(gid); },
    async deleteMemberProfile() { return false; },
    async findMembersByIds(ids) {
      mongoReads += 1;
      await delay(randBetween(35, 65));
      return ids.map((id) => memberDocs.get(id)).filter((m): m is GuildMemberProfile => Boolean(m));
    },
    async upsertMemberProfile(p) { memberDocs.set(p._id, p); },
    async deleteMembersForGuild() { return 0; },
  };

  const mockSocialRepo: ISocialGraphRepository = {
    async deleteEdge() { return false; },
    async findEdgesByIds(ids) {
      mongoReads += 1;
      await delay(randBetween(35, 65));
      return ids.map((id) => edgeDocs.get(id)).filter((e): e is GuildSocialEdge => Boolean(e));
    },
    async upsertEdge(e) { edgeDocs.set(e._id, e); },
    async deleteEdgesForGuild() { return 0; },
  };

  const mockEpisodicRepo: IEpisodicRepository = {
    async insertEpisode() {},
    async findRecentByConversation(k) {
      mongoReads += 1;
      await delay(randBetween(35, 65));
      return episodicDocs.get(k) ?? [];
    },

  };

  const mockEmbeddings: IEmbeddingPort = {
    model: 'gemini-embedding-2',
    dimensions: 768,
    async embedQuery(text) {
      embedCalls += 1;
      await delay(randBetween(120, 220));
      let hash = 0;
      for (let i = 0; i < text.length; i++) hash = (hash * 31 + text.charCodeAt(i)) | 0;
      return new Float32Array(makeUnitVec(hash));
    },
    async embedDocuments(inputs) {
      const m = new Map<string, Float32Array>();
      for (const item of inputs) m.set(item.id, new Float32Array(makeUnitVec(item.id.length)));
      return m;
    },
  };

  const mockExtractor: IMemoryExtractorPort = {
    async extractFromBatch() { return { userFacts: [], guildFacts: [], memberFacts: [], socialEdges: [] }; },
    async reconcileGrayZone() { return []; },
    async buildUserProfileCard() { return '- Global summary'; },
    async buildGuildCard() { return '- Guild summary'; },
    async consolidateFacts() { return []; },
  };

  const caches = new MemoryCacheRegistry();
  const reconciler = new MemoryReconciler(mockMemoryRepo, mockEmbeddings, mockExtractor, caches);
  const profileCards = new ProfileCardService(mockMemoryRepo, mockGuildRepo, mockExtractor, caches);
  const memorySvc = new MemoryService(mockMemoryRepo, mockEmbeddings, caches, reconciler);
  const guildSvc = new GuildMemoryService(mockGuildRepo, mockSocialRepo, mockMemoryRepo, caches, profileCards);
  const episodicSvc = new EpisodicService(mockEpisodicRepo, caches);

  const elMonitor = monitorEventLoopDelay({ resolution: 10 });
  elMonitor.enable();

  const coldLatencies: number[] = [];
  const warmLatencies: number[] = [];
  const cpuUsList: number[] = [];
  let warmMongoReads = 0;

  // Run turns: first pass warms active users, second pass measures warm hits
  for (let pass = 0; pass < 2; pass++) {
    const startReads = mongoReads;
    for (let t = 0; t < TURNS; t++) {
      const uid = `u${t % ACTIVE_USERS}`;
      const gid = GUILDS[t % GUILDS.length]!;
      const ctx: MemoryContext = t % 4 === 0 ? { kind: 'dm', userId: uid } : { kind: 'guild', userId: uid, guildId: gid };
      const query = `tell me about project_${t % 10} and topic_${t % 15}`;

      const cpuStart = process.cpuUsage();
      const t0 = performance.now();
      const deadline = createMemoryDeadline(300);

      await Promise.all([
        memorySvc.prefetch({ ctx, queryText: query, userMemoryEnabled: true, timeoutMs: deadline.remainingMs() }),
        ctx.kind === 'guild'
          ? deadline.race(
              guildSvc.prefetch({
                ctx,
                serverMemoryEnabled: true,
                mentionedUserIds: [`u${(t + 1) % ACTIVE_USERS}`],
                recentSpeakerIds: [`u${(t + 2) % ACTIVE_USERS}`],
                liveRoles: [],
              }),
              () => ({ serverCard: null, memberProfiles: [], socialEdges: [], hasActiveBeef: false }),
            )
          : Promise.resolve(undefined),
        deadline.race(episodicSvc.prefetchRecent(`guild:${gid}:channel:c1`), () => []),
      ]);

      const elapsed = performance.now() - t0;
      const cpuDelta = process.cpuUsage(cpuStart);
      cpuUsList.push((cpuDelta.user + cpuDelta.system) / 1000);

      if (pass === 0) coldLatencies.push(elapsed);
      else warmLatencies.push(elapsed);
    }
    if (pass === 1) warmMongoReads = mongoReads - startReads;
  }

  // Churn test across all 1,000 users
  const rssBeforeChurn = process.memoryUsage().rss / (1024 * 1024);
  for (let u = 0; u < TOTAL_USERS; u += 4) {
    await memorySvc.prefetch({
      ctx: { kind: 'guild', userId: `u${u}`, guildId: GUILDS[u % GUILDS.length]! },
      queryText: `topic_${u % 15}`,
      userMemoryEnabled: true,
      timeoutMs: 300,
    });
  }
  const rssAfterChurn = process.memoryUsage().rss / (1024 * 1024);
  const elP99 = Math.round((elMonitor.percentile(99) / 1e6) * 100) / 100;
  elMonitor.disable();

  const summary = {
    coldMs: { p50: pct(coldLatencies, 50), p95: pct(coldLatencies, 95), p99: pct(coldLatencies, 99) },
    warmMs: { p50: pct(warmLatencies, 50), p95: pct(warmLatencies, 95), p99: pct(warmLatencies, 99) },
    cpuPerTurnMs: { p50: pct(cpuUsList, 50), p95: pct(cpuUsList, 95) },
    totalTurns: TURNS * 2,
    mongoReadsTotal: mongoReads,
    warmMongoReadsPerTurn: Math.round((warmMongoReads / TURNS) * 100) / 100,
    l2CallRatePct: Math.round((l2Calls / (TURNS * 2)) * 1000) / 10,
    embedCalls,
    cacheBytesMb: Math.round((caches.totalUsedBytes() / (1024 * 1024)) * 100) / 100,
    rssBeforeChurnMb: Math.round(rssBeforeChurn * 10) / 10,
    rssAfterChurnMb: Math.round(rssAfterChurn * 10) / 10,
    eventLoopP99Ms: elP99,
  };
  console.log(JSON.stringify(summary, null, 2));
}

runBenchmark().catch((err) => {
  console.error(err);
  process.exit(1);
});
