import { randomUUID } from 'node:crypto';
import { LIMITS } from '../../config/limits.config.js';
import { logger } from '../../shared/logger.js';
import type {
  IEmbeddingPort,
  IMemoryRepository,
  MemoryContext,
  MemoryFact,
  MemoryFactKind,
  MemoryFactSource,
  MemoryScope,
  UserMemoryProfile,
  UserRelationshipState,
} from '../ports/memory.port.js';
import { buildCentroidIndexAsync } from './centroid-index.js';
import type { MemoryDeadline } from './deadline.js';
import type { HotFactEntry, HotUserIndex, MemoryCacheRegistry } from './memory.caches.js';
import { memoryMetrics } from './memory-metrics.js';
import {
  buildContextDigest,
  isTrivialQueryText,
  removeFactFromHotIndex,
  toHotFactEntry,
} from './partitioned-hot-index.js';
import { defaultRelationship } from './profile-card.service.js';
import { quantizeUnitVector, rankHotFacts, type RankedFact } from './ranker.js';
import type { MemoryReconciler } from './reconciler.js';
import {
  buildVectorScopeFilter,
  canReadFact,
  canReadRelationship,
  checkNeverStore,
} from './scope.policy.js';

export interface ContextDigestItem {
  readonly factId: string;
  readonly kind: MemoryFactKind;
  readonly text: string;
  readonly visibilityTag?: 'from a server';
}

export interface MemoryPrefetchRequest {
  readonly ctx: MemoryContext;
  readonly queryText: string;
  readonly userMemoryEnabled: boolean;
  readonly timeoutMs?: number;
  readonly deadline?: MemoryDeadline;
}

export interface MemoryPrefetchResult {
  readonly profile: UserMemoryProfile | null;
  readonly relationshipMode: 'full' | 'tone_only';
  readonly deltaFacts: readonly RankedFact[];
  readonly contextDigest?: readonly ContextDigestItem[];
  readonly source: 'disabled' | 'l1_ram' | 'l2_vector' | 'lexical_fallback' | 'timeout';
  readonly elapsedMs: number;
}

export interface ExplicitSaveInput {
  readonly text: string;
  readonly kind?: MemoryFactKind;
  readonly scope?: MemoryScope;
  readonly importance?: number;
  readonly channelId?: string;
  readonly messageId?: string;
}

export interface SaveMemoryResult {
  readonly saved: boolean;
  readonly action?: 'ADD' | 'UPDATE' | 'SUPERSEDE' | 'NOOP';
  readonly blockedReason?: string;
}

export interface ForgetMemoryResult {
  readonly deletedCount: number;
  readonly deletedIds: readonly string[];
}

function withLazyFallbackTimeout<T>(
  promise: Promise<T>,
  ms: number,
  buildFallback: () => T,
): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(buildFallback());
      }
    }, ms);
    timer.unref();
    promise
      .then((v) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(v);
        }
      })
      .catch(() => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(buildFallback());
        }
      });
  });
}

const toHotEntry = toHotFactEntry;

export class MemoryService {
  private readonly inflightProfile = new Map<string, Promise<UserMemoryProfile | null>>();
  private readonly inflightHotIndex = new Map<string, Promise<HotUserIndex>>();
  private readonly pendingTouches = new Map<string, Set<string>>();
  private touchTimer: NodeJS.Timeout | null = null;
  private degradedMode = false;

  constructor(
    private readonly repo: IMemoryRepository,
    private readonly embeddings: IEmbeddingPort,
    private readonly caches: MemoryCacheRegistry,
    private readonly reconciler: MemoryReconciler,
  ) {}

  /** Cache-first fire-and-forget warm-up started in parallel with triage (zero embeddings). */
  warmUp(userId: string): void {
    if (!this.caches.profileCard.has(userId) && !this.caches.isNegativeMiss(`p:${userId}`)) {
      void this.getOrLoadProfile(userId).catch(() => undefined);
    }
    if (!this.caches.hotIndex.has(userId)) {
      void this.getOrLoadHotIndex(userId).catch(() => undefined);
    }
  }

  setDegradedMode(degraded: boolean): void {
    this.degradedMode = degraded;
  }

  isDegradedMode(): boolean {
    return this.degradedMode;
  }

  startTouchFlusher(): void {
    if (this.touchTimer) return;
    this.touchTimer = setInterval(() => {
      void this.flushPendingTouches();
    }, LIMITS.MEMORY_V2.TOUCH_FLUSH_INTERVAL_MS);
    this.touchTimer.unref();
  }

  async stop(): Promise<void> {
    if (this.touchTimer) {
      clearInterval(this.touchTimer);
      this.touchTimer = null;
    }
    await this.flushPendingTouches();
  }

  async flushPendingTouches(): Promise<number> {
    if (this.pendingTouches.size === 0) return 0;
    const snapshot = Array.from(this.pendingTouches.entries()).map(([userId, set]) => ({
      userId,
      factIds: Array.from(set),
    }));
    this.pendingTouches.clear();

    const now = new Date();
    try {
      if (this.repo.batchTouchFacts) {
        await this.repo.batchTouchFacts(snapshot, now);
      } else {
        await Promise.all(
          snapshot.map((entry) =>
            this.repo.touchFacts(entry.userId, entry.factIds, now).catch(() => undefined),
          ),
        );
      }
      return snapshot.reduce((acc, e) => acc + e.factIds.length, 0);
    } catch (err) {
      logger.debug({ err }, 'Batched touchFacts flush failed');
      return 0;
    }
  }

  private bufferTouchFacts(userId: string, factIds: readonly string[]): void {
    if (factIds.length === 0) return;
    let set = this.pendingTouches.get(userId);
    if (!set) {
      if (this.pendingTouches.size >= 2_000) return;
      set = new Set<string>();
      this.pendingTouches.set(userId, set);
    }
    for (const id of factIds) set.add(id);
  }

  /** Synchronous BM25-lite lexical ranking over cached L1 HotUserIndex (< 0.5ms CPU). */
  rankCachedHotFactsLexical(ctx: MemoryContext, queryText: string): RankedFact[] {
    const cached = this.caches.hotIndex.get(ctx.userId);
    if (!cached || cached.facts.length === 0) return [];

    const visibleEntries: HotFactEntry[] = [];
    const tagMap = new Map<string, 'from a server' | undefined>();
    for (const f of cached.facts) {
      const vis = canReadFact(f.scope, ctx);
      if (vis.allowed) {
        visibleEntries.push(f);
        tagMap.set(f._id, vis.tag);
      }
    }
    if (visibleEntries.length === 0) return [];

    return rankHotFacts(visibleEntries, queryText, null, {
      finalLimit: LIMITS.MEMORY_V2.DELTA_MAX_FACTS,
    }).map((r) => ({ ...r, visibilityTag: tagMap.get(r.factId) }));
  }

  async prefetch(req: MemoryPrefetchRequest): Promise<MemoryPrefetchResult> {
    const start = Date.now();
    const relMode = canReadRelationship(req.ctx).mode;

    if (!req.userMemoryEnabled) {
      return {
        profile: null,
        relationshipMode: relMode,
        deltaFacts: [],
        source: 'disabled',
        elapsedMs: 0,
      };
    }

    const buildFallback = (): MemoryPrefetchResult => {
      memoryMetrics.inc('deadlineHit');
      const lexicalFacts = this.rankCachedHotFactsLexical(req.ctx, req.queryText);
      const cachedHot = this.caches.hotIndex.get(req.ctx.userId);
      const digest = cachedHot
        ? buildContextDigest(
            cachedHot.facts,
            req.ctx,
            new Set(lexicalFacts.map((f) => f.factId)),
            5,
          )
        : [];
      return {
        profile: this.caches.profileCard.get(req.ctx.userId) ?? null,
        relationshipMode: relMode,
        deltaFacts: lexicalFacts,
        contextDigest: digest,
        source: lexicalFacts.length > 0 ? 'lexical_fallback' : 'timeout',
        elapsedMs: Date.now() - start,
      };
    };

    if (req.deadline) {
      return req.deadline.race(this.runPrefetch(req, start, relMode), buildFallback);
    }

    const timeoutMs = req.timeoutMs ?? LIMITS.MEMORY_V2.PREFETCH_TIMEOUT_MS;
    return withLazyFallbackTimeout(this.runPrefetch(req, start, relMode), timeoutMs, buildFallback);
  }

  private async resolveQueryVector(
    queryText: string,
  ): Promise<{ floatVec: Float32Array | null; int8Vec: Int8Array | null }> {
    const trimmed = queryText.trim();
    if (!trimmed) return { floatVec: null, int8Vec: null };
    if (isTrivialQueryText(trimmed)) {
      memoryMetrics.inc('trivialEmbedSkipped');
      return { floatVec: null, int8Vec: null };
    }

    const cachedInt8 = this.caches.getCachedQueryEmbedding(trimmed);
    if (cachedInt8) {
      return { floatVec: null, int8Vec: cachedInt8 };
    }

    if (this.degradedMode) {
      return { floatVec: null, int8Vec: null };
    }

    const t0 = performance.now();
    const floatVec = await this.embeddings.embedQuery(trimmed).catch(() => null);
    memoryMetrics.recordStage('embed', performance.now() - t0);
    if (!floatVec) return { floatVec: null, int8Vec: null };

    const int8Vec = quantizeUnitVector(floatVec);
    this.caches.setCachedQueryEmbedding(trimmed, int8Vec);
    return { floatVec, int8Vec };
  }

  private async runPrefetch(
    req: MemoryPrefetchRequest,
    start: number,
    relMode: 'full' | 'tone_only',
  ): Promise<MemoryPrefetchResult> {
    const [profile, hotIndex, queryEmb] = await Promise.all([
      this.getOrLoadProfile(req.ctx.userId),
      this.getOrLoadHotIndex(req.ctx.userId),
      this.resolveQueryVector(req.queryText),
    ]);

    const visibleEntries: HotFactEntry[] = [];
    const tagMap = new Map<string, 'from a server' | undefined>();
    for (const f of hotIndex.facts) {
      const vis = canReadFact(f.scope, req.ctx);
      if (vis.allowed) {
        visibleEntries.push(f);
        tagMap.set(f._id, vis.tag);
      }
    }

    const rankT0 = performance.now();
    const l1QueryVec = queryEmb.int8Vec ?? queryEmb.floatVec;
    const l1Ranked = rankHotFacts(visibleEntries, req.queryText, l1QueryVec, {
      finalLimit: LIMITS.MEMORY_V2.DELTA_MAX_FACTS,
      centroidIndex: hotIndex.centroidIndex,
      indexFactPool: hotIndex.facts,
      isVisible: (f) => tagMap.has(f._id),
    }).map((r) => ({ ...r, visibilityTag: tagMap.get(r.factId) }));
    memoryMetrics.recordStage('ram_rank', performance.now() - rankT0);

    const topScore = l1Ranked[0]?.score ?? 0;
    let finalFacts: RankedFact[] = l1Ranked;
    let source: MemoryPrefetchResult['source'] = l1QueryVec ? 'l1_ram' : 'lexical_fallback';
    if (!l1QueryVec) memoryMetrics.inc('lexicalFallback');

    // P5 fix: NEVER call L2 $vectorSearch when L1 is complete (holds all active facts for this user)
    const canRunL2 =
      !hotIndex.complete &&
      !this.degradedMode &&
      Boolean(l1QueryVec) &&
      topScore < LIMITS.MEMORY_V2.L2_FALLBACK_SCORE_THRESHOLD &&
      (!req.deadline || req.deadline.remainingMs() > 60);

    if (canRunL2 && l1QueryVec) {
      const l2T0 = performance.now();
      memoryMetrics.inc('l2Called');
      try {
        const vectorForAtlas = queryEmb.floatVec
          ? Array.from(queryEmb.floatVec)
          : Array.from(l1QueryVec, (v) => v / 127);
        const l2Hits = await this.repo.vectorSearch({
          queryVector: vectorForAtlas,
          filter: buildVectorScopeFilter(req.ctx, false),
          numCandidates: 60,
          limit: LIMITS.MEMORY_V2.DELTA_MAX_FACTS,
        });
        if (l2Hits.length > 0) {
          const merged = new Map<string, RankedFact>();
          for (const r of l1Ranked) merged.set(r.factId, r);
          for (const h of l2Hits) {
            const vis = canReadFact(h.fact.scope, req.ctx);
            if (!vis.allowed) continue;
            if (!merged.has(h.fact._id) || h.score > (merged.get(h.fact._id)?.score ?? 0)) {
              merged.set(h.fact._id, {
                factId: h.fact._id,
                text: h.fact.text,
                kind: h.fact.kind,
                scope: h.fact.scope,
                visibilityTag: vis.tag,
                score: h.score,
                semanticScore: h.score,
                lexicalScore: 0,
                recencyScore: 1,
                importance: h.fact.importance,
                mode: 'mrl_hybrid',
              });
            }
          }
          finalFacts = Array.from(merged.values())
            .sort((a, b) => b.score - a.score)
            .slice(0, LIMITS.MEMORY_V2.DELTA_MAX_FACTS);
          source = 'l2_vector';
        }
      } catch (err) {
        logger.debug({ err }, 'L2 $vectorSearch skipped/unavailable; keeping L1 results');
      } finally {
        memoryMetrics.recordStage('l2_vector', performance.now() - l2T0);
      }
    }

    if (finalFacts.length > 0) {
      this.bufferTouchFacts(
        req.ctx.userId,
        finalFacts.map((f) => f.factId),
      );
    }

    const contextDigest = buildContextDigest(
      hotIndex.facts,
      req.ctx,
      new Set(finalFacts.map((f) => f.factId)),
      5,
    );

    return {
      profile,
      relationshipMode: relMode,
      deltaFacts: finalFacts,
      contextDigest,
      source,
      elapsedMs: Date.now() - start,
    };
  }

  async search(
    ctx: MemoryContext,
    query: string,
    opts?: { limit?: number; includeArchived?: boolean },
  ): Promise<RankedFact[]> {
    const limit = opts?.limit ?? 8;
    const [hotIndex, queryEmb] = await Promise.all([
      this.getOrLoadHotIndex(ctx.userId),
      this.resolveQueryVector(query),
    ]);

    const visibleEntries: HotFactEntry[] = [];
    const tagMap = new Map<string, 'from a server' | undefined>();
    for (const f of hotIndex.facts) {
      const vis = canReadFact(f.scope, ctx);
      if (vis.allowed) {
        visibleEntries.push(f);
        tagMap.set(f._id, vis.tag);
      }
    }

    const l1QueryVec = queryEmb.int8Vec ?? queryEmb.floatVec;
    const merged = new Map<string, RankedFact>();
    for (const r of rankHotFacts(visibleEntries, query, l1QueryVec, {
      finalLimit: limit,
      centroidIndex: hotIndex.centroidIndex,
      indexFactPool: hotIndex.facts,
      isVisible: (f) => tagMap.has(f._id),
    })) {
      merged.set(r.factId, { ...r, visibilityTag: tagMap.get(r.factId) });
    }

    if (!this.degradedMode && l1QueryVec) {
      try {
        const vectorForAtlas = queryEmb.floatVec
          ? Array.from(queryEmb.floatVec)
          : Array.from(l1QueryVec, (v) => v / 127);
        const l2Hits = await this.repo.vectorSearch({
          queryVector: vectorForAtlas,
          filter: buildVectorScopeFilter(ctx, opts?.includeArchived ?? false),
          numCandidates: 60,
          limit,
        });
        for (const h of l2Hits) {
          const vis = canReadFact(h.fact.scope, ctx);
          if (!vis.allowed) continue;
          if (!merged.has(h.fact._id)) {
            merged.set(h.fact._id, {
              factId: h.fact._id,
              text: h.fact.text,
              kind: h.fact.kind,
              scope: h.fact.scope,
              visibilityTag: vis.tag,
              score: h.score,
              semanticScore: h.score,
              lexicalScore: 0,
              recencyScore: 1,
              importance: h.fact.importance,
              mode: 'mrl_hybrid',
            });
          }
        }
      } catch {
        const lex = await this.repo
          .lexicalSearch(buildVectorScopeFilter(ctx, opts?.includeArchived ?? false), query, limit)
          .catch(() => []);
        for (const f of lex) {
          const vis = canReadFact(f.scope, ctx);
          if (!vis.allowed || merged.has(f._id)) continue;
          merged.set(f._id, {
            factId: f._id,
            text: f.text,
            kind: f.kind,
            scope: f.scope,
            visibilityTag: vis.tag,
            score: 0.5,
            semanticScore: 0,
            lexicalScore: 0.5,
            recencyScore: 1,
            importance: f.importance,
            mode: 'lexical_fallback',
          });
        }
      }
    }

    return Array.from(merged.values())
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  async saveExplicit(ctx: MemoryContext, input: ExplicitSaveInput): Promise<SaveMemoryResult> {
    const check = checkNeverStore(input.text);
    if (check.blocked) {
      return {
        saved: false,
        blockedReason: `Refused to store sensitive information (${check.category}).`,
      };
    }

    const scope: MemoryScope =
      input.scope ??
      (ctx.kind === 'dm' ? { kind: 'dm' } : { kind: 'guild', guildId: ctx.guildId });

    if (
      ctx.kind === 'guild' &&
      (scope.kind === 'dm' || (scope.kind === 'guild' && scope.guildId !== ctx.guildId))
    ) {
      return { saved: false, blockedReason: 'Invalid scope for current server context.' };
    }

    const res = await this.reconciler.reconcile(
      ctx.userId,
      [
        {
          kind: input.kind ?? 'other',
          text: input.text.trim().slice(0, 240),
          scope,
          importance: input.importance ?? 0.85,
          confidence: 1.0,
        },
      ],
      {
        origin: 'explicit_tool',
        channelId: input.channelId,
        guildId: ctx.kind === 'guild' ? ctx.guildId : undefined,
        messageId: input.messageId,
        excerpt: input.text.slice(0, 120),
      },
    );

    // P4 fix: reconciler updates resident hotIndex in-place — no whole-user cache invalidation!
    const action =
      res.added > 0
        ? 'ADD'
        : res.updated > 0
          ? 'UPDATE'
          : res.superseded > 0
            ? 'SUPERSEDE'
            : 'NOOP';
    return { saved: res.blocked === 0, action };
  }

  async forget(
    ctx: MemoryContext,
    input: { factId?: string; query?: string },
  ): Promise<ForgetMemoryResult> {
    const deletedIds: string[] = [];

    if (input.factId) {
      const ok = await this.repo.deleteFact(ctx.userId, input.factId);
      if (ok) deletedIds.push(input.factId);
    } else if (input.query) {
      const matches = await this.search(ctx, input.query, { limit: 3 });
      for (const m of matches) {
        if (m.score >= 0.45) {
          const ok = await this.repo.deleteFact(ctx.userId, m.factId);
          if (ok) deletedIds.push(m.factId);
        }
      }
    }

    if (deletedIds.length > 0) {
      const existingHot = this.caches.hotIndex.get(ctx.userId);
      if (existingHot) {
        this.caches.hotIndex.set(
          ctx.userId,
          removeFactFromHotIndex(existingHot, new Set(deletedIds)),
        );
      }
      await this.repo.appendAudit({
        _id: randomUUID(),
        userId: ctx.userId,
        actor: 'user',
        action: 'fact_delete',
        targetId: deletedIds.join(','),
        summary: `Forgot ${deletedIds.length} memory fact(s)`,
        ts: new Date(),
      });
    }

    return { deletedCount: deletedIds.length, deletedIds };
  }

  async deleteAllUserMemory(userId: string): Promise<{ deletedFacts: number }> {
    const deletedFacts = await this.repo.deleteAllForUser(userId);
    await this.repo.deleteProfile(userId);
    this.caches.hotIndex.delete(userId);
    this.caches.profileCard.delete(userId);
    await this.repo.appendAudit({
      _id: randomUUID(),
      userId,
      actor: 'user',
      action: 'user_wipe',
      targetId: userId,
      summary: `Wiped ${deletedFacts} facts and user profile`,
      ts: new Date(),
    });
    return { deletedFacts };
  }

  async resetRelationship(userId: string): Promise<UserRelationshipState> {
    const now = new Date();
    const fresh = defaultRelationship(now);
    const existing = await this.repo.getProfile(userId);
    const updated: UserMemoryProfile = {
      _id: userId,
      card: existing?.card ?? '',
      relationship: fresh,
      countsByKind: existing?.countsByKind ?? {},
      factsVersion: (existing?.factsVersion ?? 0) + 1,
      builtAt: now,
    };
    await this.repo.upsertProfile(updated);
    this.caches.profileCard.set(userId, updated);
    await this.repo.appendAudit({
      _id: randomUUID(),
      userId,
      actor: 'user',
      action: 'relationship_reset',
      targetId: userId,
      summary: 'Reset User-Bot relationship state',
      ts: now,
    });
    return fresh;
  }

  async getProvenance(userId: string, factId: string): Promise<MemoryFactSource | null> {
    const fact = await this.repo.findFactById(userId, factId);
    return fact?.source ?? null;
  }

  async listVisibleFacts(ctx: MemoryContext): Promise<MemoryFact[]> {
    const all = await this.repo.findAllActiveFacts(ctx.userId);
    return all.filter((f) => canReadFact(f.scope, ctx).allowed);
  }

  /** Single-flight cold-load deduplication for L0 UserMemoryProfile. */
  async getOrLoadProfile(userId: string): Promise<UserMemoryProfile | null> {
    const cached = this.caches.profileCard.get(userId);
    if (cached) return cached;
    if (this.caches.isNegativeMiss(`p:${userId}`)) return null;

    const existing = this.inflightProfile.get(userId);
    if (existing) return existing;

    const p = this.repo
      .getProfile(userId)
      .then((loaded) => {
        if (loaded) {
          this.caches.clearNegativeMiss(`p:${userId}`);
          this.caches.profileCard.set(userId, loaded);
        } else {
          this.caches.markNegativeMiss(`p:${userId}`);
        }
        return loaded;
      })
      .finally(() => {
        this.inflightProfile.delete(userId);
      });

    this.inflightProfile.set(userId, p);
    return p;
  }

  /** Single-flight cold-load deduplication for L1 HotUserIndex + async centroid build. */
  private async getOrLoadHotIndex(userId: string): Promise<HotUserIndex> {
    const cached = this.caches.hotIndex.get(userId);
    if (cached) {
      memoryMetrics.inc('l1Hit');
      return cached;
    }

    const existing = this.inflightHotIndex.get(userId);
    if (existing) return existing;

    memoryMetrics.inc('coldLoad');
    const p = this.repo
      .findActiveHotFacts(userId, LIMITS.MEMORY_V2.L1_MAX_FACTS_PER_USER)
      .then((facts) => {
        const idx: HotUserIndex = {
          userId,
          facts: facts.map(toHotEntry),
          loadedAt: Date.now(),
          complete: facts.length < LIMITS.MEMORY_V2.L1_MAX_FACTS_PER_USER,
        };
        this.caches.hotIndex.set(userId, idx);
        if (!this.degradedMode && idx.facts.length >= LIMITS.MEMORY_V2.KMEANS_MIN_FACTS) {
          this.scheduleCentroidBuild(idx);
        }
        return idx;
      })
      .finally(() => {
        this.inflightHotIndex.delete(userId);
      });

    this.inflightHotIndex.set(userId, p);
    return p;
  }

  private scheduleCentroidBuild(idx: HotUserIndex): void {
    setImmediate(() => {
      if (this.degradedMode) return;
      void buildCentroidIndexAsync(idx.facts)
        .then((built) => {
          if (built) idx.centroidIndex = built;
        })
        .catch(() => undefined);
    });
  }
}
