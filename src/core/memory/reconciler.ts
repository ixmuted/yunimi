import { randomUUID } from 'node:crypto';
import { LIMITS } from '../../config/limits.config.js';
import { logger } from '../../shared/logger.js';
import type {
  ExtractedFactCandidate,
  GrayZonePair,
  IEmbeddingPort,
  IMemoryExtractorPort,
  IMemoryRepository,
  MemoryFact,
  MemoryFactSource,
} from '../ports/memory.port.js';
import { selectTopClusterFactIndices } from './centroid-index.js';
import type { HotFactEntry, MemoryCacheRegistry } from './memory.caches.js';
import { memoryMetrics } from './memory-metrics.js';
import { clampExtractedScope } from './partitioned-hot-index.js';
import { cosineFloat32, cosineInt8, MRL_FINE_DIMS, quantizeUnitVector } from './ranker.js';
import { checkNeverStore } from './scope.policy.js';

export interface ReconcileSummary {
  added: number;
  updated: number;
  superseded: number;
  nooped: number;
  blocked: number;
  mutatedFacts?: MemoryFact[];
}

interface CandidateMatch {
  readonly _id: string;
  readonly text: string;
  readonly kind: MemoryFact['kind'];
  readonly scope: MemoryFact['scope'];
  readonly validFrom: Date;
}

/**
 * Deterministic-first memory reconciler:
 * - > 0.92 cosine -> NOOP (duplicate)
 * - < 0.60 cosine -> ADD immediately
 * - 0.60..0.92 -> single batched LLM call returning ADD | UPDATE | SUPERSEDE | NOOP
 * Above RECONCILE_HOT_ONLY_THRESHOLD (100 active facts), matches against cached HotUserIndex
 * (+ centroid index if present) and only queries MongoDB $vectorSearch (limit 15) on gray-zone/cold misses.
 */
export class MemoryReconciler {
  constructor(
    private readonly repo: IMemoryRepository,
    private readonly embeddings: IEmbeddingPort,
    private readonly extractor: IMemoryExtractorPort,
    private readonly caches?: MemoryCacheRegistry,
  ) {}

  async reconcile(
    userId: string,
    candidates: readonly ExtractedFactCandidate[],
    source: Omit<MemoryFactSource, 'recordedAt'>,
  ): Promise<ReconcileSummary> {
    const summary: ReconcileSummary = {
      added: 0,
      updated: 0,
      superseded: 0,
      nooped: 0,
      blocked: 0,
      mutatedFacts: [],
    };

    if (candidates.length === 0) return summary;

    const validCandidates: Array<{ id: string; candidate: ExtractedFactCandidate }> = [];
    for (const c of candidates) {
      const check = checkNeverStore(c.text);
      if (check.blocked) {
        summary.blocked += 1;
        continue;
      }
      const safeScope =
        source.origin === 'auto_extract'
          ? clampExtractedScope(c.scope, source.guildId)
          : c.scope;
      validCandidates.push({ id: randomUUID(), candidate: { ...c, scope: safeScope } });
    }

    if (validCandidates.length === 0) return summary;

    const activeCount = await this.repo.countActiveFacts(userId).catch(() => 0);
    const hotIndex = this.caches?.hotIndex.get(userId);
    const useHotOnlyFastPath =
      activeCount > LIMITS.MEMORY_V2.RECONCILE_HOT_ONLY_THRESHOLD && hotIndex !== undefined;

    const [existingFacts, vecMap] = await Promise.all([
      useHotOnlyFastPath ? Promise.resolve([] as MemoryFact[]) : this.repo.findAllActiveFacts(userId),
      this.embeddings
        .embedDocuments(
          validCandidates.map((v) => ({
            id: v.id,
            text: v.candidate.text,
            instruction: `title: ${v.candidate.kind} | text: `,
          })),
        )
        .catch(() => new Map<string, Float32Array>()),
    ]);

    const now = new Date();
    const grayZone: GrayZonePair[] = [];
    const grayCandidateMap = new Map<
      string,
      { candidate: ExtractedFactCandidate; vec?: Float32Array }
    >();

    for (const item of validCandidates) {
      const vec = vecMap.get(item.id);
      let bestSim = 0;
      let nearest: CandidateMatch | null = null;

      if (useHotOnlyFastPath && hotIndex) {
        const match = this.findNearestInHotIndex(hotIndex.facts, hotIndex.centroidIndex, item.candidate.text, vec);
        bestSim = match.sim;
        nearest = match.nearest;

        // If candidate falls in gray zone or low confidence on hot subset, refine with bounded $vectorSearch (limit 15)
        if (vec && bestSim < LIMITS.MEMORY_V2.RECONCILE_NOOP_SIMILARITY) {
          try {
            const hits = await this.repo.vectorSearch({
              queryVector: Array.from(vec),
              filter: { userId, status: 'active', allowedScopeKinds: ['global', 'guild', 'dm'] },
              numCandidates: 45,
              limit: 15,
            });
            for (const h of hits) {
              if (h.score > bestSim) {
                bestSim = h.score;
                nearest = {
                  _id: h.fact._id,
                  text: h.fact.text,
                  kind: h.fact.kind,
                  scope: h.fact.scope,
                  validFrom: h.fact.validFrom,
                };
              }
            }
          } catch {
            // Keep hot-index match if $vectorSearch is unavailable
          }
        }
      } else if (vec) {
        for (const ex of existingFacts) {
          if (!ex.emb?.v.length) continue;
          const sim = cosineFloat32(vec, ex.emb.v);
          if (sim > bestSim) {
            bestSim = sim;
            nearest = {
              _id: ex._id,
              text: ex.text,
              kind: ex.kind,
              scope: ex.scope,
              validFrom: ex.validFrom,
            };
          }
        }
      } else {
        const lower = item.candidate.text.trim().toLowerCase();
        const dup = existingFacts.find((e) => e.text.trim().toLowerCase() === lower);
        if (dup) {
          bestSim = 1;
          nearest = {
            _id: dup._id,
            text: dup.text,
            kind: dup.kind,
            scope: dup.scope,
            validFrom: dup.validFrom,
          };
        }
      }

      if (bestSim > LIMITS.MEMORY_V2.RECONCILE_NOOP_SIMILARITY) {
        summary.nooped += 1;
        continue;
      }

      if (bestSim < LIMITS.MEMORY_V2.RECONCILE_ADD_SIMILARITY || !nearest) {
        await this.insertNewFact(userId, item.id, item.candidate, vec, source, now);
        summary.added += 1;
        continue;
      }

      grayZone.push({
        candidateId: item.id,
        candidate: item.candidate,
        nearestExisting: nearest,
        similarity: bestSim,
      });
      grayCandidateMap.set(item.id, { candidate: item.candidate, vec });
    }

    if (grayZone.length > 0) {
      let decisions: Awaited<ReturnType<IMemoryExtractorPort['reconcileGrayZone']>> = [];
      try {
        decisions = await this.extractor.reconcileGrayZone(grayZone);
      } catch (err) {
        logger.warn({ err }, 'Gray-zone reconciliation LLM failed; defaulting to ADD');
        decisions = grayZone.map((g) => ({ candidateId: g.candidateId, action: 'ADD' as const }));
      }

      for (const dec of decisions) {
        const entry = grayCandidateMap.get(dec.candidateId);
        if (!entry) continue;

        if (dec.action === 'NOOP') {
          summary.nooped += 1;
          continue;
        }

        if (dec.action === 'UPDATE' && dec.targetFactId) {
          const text = (dec.mergedText ?? entry.candidate.text).slice(0, 240);
          await this.repo.updateFact(userId, dec.targetFactId, {
            text,
            importance: Math.max(0.1, Math.min(1, entry.candidate.importance)),
            emb: entry.vec
              ? { model: 'gemini-embedding-2', dim: 768, v: Array.from(entry.vec) }
              : undefined,
            updatedAt: now,
          });
          summary.updated += 1;
          continue;
        }

        if (dec.action === 'SUPERSEDE' && dec.targetFactId) {
          const newId = randomUUID();
          const newCandidate: ExtractedFactCandidate = {
            ...entry.candidate,
            text: (dec.mergedText ?? entry.candidate.text).slice(0, 240),
          };
          await this.insertNewFact(userId, newId, newCandidate, entry.vec, source, now);
          await this.repo.updateFact(userId, dec.targetFactId, {
            status: 'superseded',
            validTo: now,
            supersededBy: newId,
            updatedAt: now,
          });
          summary.superseded += 1;
          continue;
        }

        await this.insertNewFact(userId, randomUUID(), entry.candidate, entry.vec, source, now);
        summary.added += 1;
      }
    }

    return summary;
  }

  private findNearestInHotIndex(
    facts: readonly HotFactEntry[],
    centroidIndex: import('./centroid-index.js').UserCentroidIndex | null | undefined,
    candidateText: string,
    vec: Float32Array | undefined,
  ): { sim: number; nearest: CandidateMatch | null } {
    if (!vec) {
      const lower = candidateText.trim().toLowerCase();
      const dup = facts.find((f) => f.text.trim().toLowerCase() === lower);
      return dup
        ? {
            sim: 1,
            nearest: {
              _id: dup._id,
              text: dup.text,
              kind: dup.kind,
              scope: dup.scope,
              validFrom: dup.lastAccessedAt,
            },
          }
        : { sim: 0, nearest: null };
    }

    const qInt8 = quantizeUnitVector(vec);
    const pool: readonly HotFactEntry[] =
      centroidIndex && centroidIndex.clusters.length > 0
        ? selectTopClusterFactIndices(centroidIndex, qInt8, LIMITS.MEMORY_V2.KMEANS_TOP_CLUSTERS)
            .map((i) => facts[i])
            .filter((f): f is HotFactEntry => Boolean(f))
        : facts;

    let bestSim = 0;
    let best: HotFactEntry | null = null;
    for (const f of pool) {
      if (!f.embInt8) continue;
      const sim = cosineInt8(qInt8, f.embInt8, MRL_FINE_DIMS);
      if (sim > bestSim) {
        bestSim = sim;
        best = f;
      }
    }

    return {
      sim: bestSim,
      nearest: best
        ? {
            _id: best._id,
            text: best.text,
            kind: best.kind,
            scope: best.scope,
            validFrom: best.lastAccessedAt,
          }
        : null,
    };
  }

  private async insertNewFact(
    userId: string,
    factId: string,
    candidate: ExtractedFactCandidate,
    vec: Float32Array | undefined,
    source: Omit<MemoryFactSource, 'recordedAt'>,
    now: Date,
  ): Promise<void> {
    const embQ = vec ? Buffer.from(quantizeUnitVector(vec)) : undefined;
    const fact: MemoryFact = {
      _id: factId,
      userId,
      kind: candidate.kind,
      text: candidate.text.slice(0, 240),
      scope: candidate.scope,
      importance: Math.max(0.1, Math.min(1, candidate.importance)),
      confidence: Math.max(0.1, Math.min(1, candidate.confidence)),
      status: 'active',
      emb: vec
        ? { model: 'gemini-embedding-2', dim: 768, v: Array.from(vec) }
        : undefined,
      embQ,
      source: { ...source, recordedAt: now },
      validFrom: now,
      accessCount: 0,
      lastAccessedAt: now,
      createdAt: now,
      updatedAt: now,
    };
    await this.repo.insertFact(fact);
    if (this.caches) {
      const existingHot = this.caches.hotIndex.get(userId);
      if (existingHot) {
        const { upsertFactInHotIndex } = await import('./partitioned-hot-index.js');
        this.caches.hotIndex.set(
          userId,
          upsertFactInHotIndex(existingHot, fact, LIMITS.MEMORY_V2.L1_MAX_FACTS_PER_USER),
        );
      }
    }
    await this.repo.appendAudit({
      _id: randomUUID(),
      userId,
      actor: source.origin === 'explicit_tool' ? 'user' : 'system',
      action: 'fact_add',
      targetId: factId,
      summary: fact.text.slice(0, 100),
      ts: now,
    });
  }
}
