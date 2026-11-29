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
import type { HotFactEntry, HotUserIndex, MemoryCacheRegistry } from './memory.caches.js';
import { defaultRelationship } from './profile-card.service.js';
import { quantizeUnitVector, rankHotFacts, type RankedFact } from './ranker.js';
import type { MemoryReconciler } from './reconciler.js';
import {
  buildVectorScopeFilter,
  canReadFact,
  canReadRelationship,
  checkNeverStore,
} from './scope.policy.js';

export interface MemoryPrefetchRequest {
  readonly ctx: MemoryContext;
  readonly queryText: string;
  readonly userMemoryEnabled: boolean;
  readonly timeoutMs?: number;
}

export interface MemoryPrefetchResult {
  readonly profile: UserMemoryProfile | null;
  readonly relationshipMode: 'full' | 'tone_only';
  readonly deltaFacts: readonly RankedFact[];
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

function withFallbackTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(fallback);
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
          resolve(fallback);
        }
      });
  });
}

function toHotEntry(fact: MemoryFact): HotFactEntry {
  return {
    _id: fact._id,
    kind: fact.kind,
    text: fact.text,
    scope: fact.scope,
    importance: fact.importance,
    lastAccessedAt: fact.lastAccessedAt,
    embInt8: fact.emb?.v.length ? quantizeUnitVector(fact.emb.v) : null,
  };
}

export class MemoryService {
  constructor(
    private readonly repo: IMemoryRepository,
    private readonly embeddings: IEmbeddingPort,
    private readonly caches: MemoryCacheRegistry,
    private readonly reconciler: MemoryReconciler,
  ) {}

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

    const timeoutMs = req.timeoutMs ?? LIMITS.MEMORY_V2.PREFETCH_TIMEOUT_MS;
    const timeoutResult: MemoryPrefetchResult = {
      profile: this.caches.profileCard.get(req.ctx.userId) ?? null,
      relationshipMode: relMode,
      deltaFacts: [],
      source: 'timeout',
      elapsedMs: timeoutMs,
    };

    return withFallbackTimeout(this.runPrefetch(req, start, relMode), timeoutMs, timeoutResult);
  }

  private async runPrefetch(
    req: MemoryPrefetchRequest,
    start: number,
    relMode: 'full' | 'tone_only',
  ): Promise<MemoryPrefetchResult> {
    const [profile, hotIndex, queryVec] = await Promise.all([
      this.getOrLoadProfile(req.ctx.userId),
      this.getOrLoadHotIndex(req.ctx.userId),
      req.queryText.trim()
        ? this.embeddings.embedQuery(req.queryText).catch(() => null)
        : Promise.resolve(null),
    ]);

    const visibleEntries: Array<{ entry: HotFactEntry; tag?: 'from a server' }> = [];
    for (const f of hotIndex.facts) {
      const vis = canReadFact(f.scope, req.ctx);
      if (vis.allowed) {
        visibleEntries.push({ entry: f, tag: vis.tag });
      }
    }

    const tagMap = new Map(visibleEntries.map((v) => [v.entry._id, v.tag]));
    const l1Ranked = rankHotFacts(
      visibleEntries.map((v) => v.entry),
      req.queryText,
      queryVec,
      { finalLimit: LIMITS.MEMORY_V2.DELTA_MAX_FACTS },
    ).map((r) => ({ ...r, visibilityTag: tagMap.get(r.factId) }));

    const topScore = l1Ranked[0]?.score ?? 0;
    let finalFacts: RankedFact[] = l1Ranked;
    let source: MemoryPrefetchResult['source'] = queryVec ? 'l1_ram' : 'lexical_fallback';

    if (queryVec && topScore < LIMITS.MEMORY_V2.L2_FALLBACK_SCORE_THRESHOLD) {
      try {
        const l2Hits = await this.repo.vectorSearch({
          queryVector: Array.from(queryVec),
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
      }
    }

    if (finalFacts.length > 0) {
      void this.repo
        .touchFacts(
          req.ctx.userId,
          finalFacts.map((f) => f.factId),
          new Date(),
        )
        .catch(() => undefined);
    }

    return {
      profile,
      relationshipMode: relMode,
      deltaFacts: finalFacts,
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
    const [hotIndex, queryVec] = await Promise.all([
      this.getOrLoadHotIndex(ctx.userId),
      this.embeddings.embedQuery(query).catch(() => null),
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

    const merged = new Map<string, RankedFact>();
    for (const r of rankHotFacts(visibleEntries, query, queryVec, { finalLimit: limit })) {
      merged.set(r.factId, { ...r, visibilityTag: tagMap.get(r.factId) });
    }

    if (queryVec) {
      try {
        const l2Hits = await this.repo.vectorSearch({
          queryVector: Array.from(queryVec),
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

    this.caches.hotIndex.delete(ctx.userId);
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
      this.caches.hotIndex.delete(ctx.userId);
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

  async getOrLoadProfile(userId: string): Promise<UserMemoryProfile | null> {
    const cached = this.caches.profileCard.get(userId);
    if (cached) return cached;
    const loaded = await this.repo.getProfile(userId);
    if (loaded) this.caches.profileCard.set(userId, loaded);
    return loaded;
  }

  private async getOrLoadHotIndex(userId: string): Promise<HotUserIndex> {
    const cached = this.caches.hotIndex.get(userId);
    if (cached) return cached;
    const facts = await this.repo.findActiveHotFacts(
      userId,
      LIMITS.MEMORY_V2.L1_MAX_FACTS_PER_USER,
    );
    const idx: HotUserIndex = {
      userId,
      facts: facts.map(toHotEntry),
      loadedAt: Date.now(),
    };
    this.caches.hotIndex.set(userId, idx);
    return idx;
  }
}
