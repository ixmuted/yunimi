import { LIMITS } from '../../config/limits.config.js';
import {
  selectTopClusterFactIndices,
  type UserCentroidIndex,
} from './centroid-index.js';
import type { HotFactEntry } from './memory.caches.js';

export interface RankOptions {
  readonly coarseTopK?: number;
  readonly finalLimit?: number;
  readonly now?: Date;
  /** Optional 256-d MRL K-means++ centroid index for top-2 cluster pre-filtering. */
  readonly centroidIndex?: UserCentroidIndex | null;
  /** Original full facts array when `facts` is a filtered subset, or pass `facts` directly if unfiltered. */
  readonly indexFactPool?: readonly HotFactEntry[];
  /** Optional visibility predicate when using `centroidIndex` over `indexFactPool`. */
  readonly isVisible?: (fact: HotFactEntry) => boolean;
}

export interface RankedFact {
  readonly factId: string;
  readonly text: string;
  readonly kind: HotFactEntry['kind'];
  readonly scope: HotFactEntry['scope'];
  readonly visibilityTag?: 'from a server';
  readonly score: number;
  readonly semanticScore: number;
  readonly lexicalScore: number;
  readonly recencyScore: number;
  readonly importance: number;
  readonly mode: 'mrl_hybrid' | 'lexical_fallback';
}

export const RECENCY_FLOOR = LIMITS.MEMORY_V2.RECENCY_FLOOR;
export const MRL_COARSE_DIMS = LIMITS.MEMORY_V2.MRL_COARSE_DIM;
export const MRL_FINE_DIMS = LIMITS.MEMORY_V2.EMBEDDING_DIM;

export function quantizeUnitVector(vec: readonly number[] | Float32Array): Int8Array {
  let maxAbs = 0;
  for (let i = 0; i < vec.length; i++) {
    const a = Math.abs(vec[i]!);
    if (a > maxAbs) maxAbs = a;
  }
  const out = new Int8Array(vec.length);
  if (maxAbs === 0) return out;
  const scale = 127 / maxAbs;
  for (let i = 0; i < vec.length; i++) {
    out[i] = Math.max(-127, Math.min(127, Math.round(vec[i]! * scale)));
  }
  return out;
}

export function cosineInt8(a: Int8Array, b: Int8Array, dims: number): number {
  const n = Math.min(dims, a.length, b.length);
  if (n === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < n; i++) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  if (normA === 0 || normB === 0) return 0;
  return Math.max(0, Math.min(1, dot / (Math.sqrt(normA) * Math.sqrt(normB))));
}

export function cosineFloat32(
  a: readonly number[] | Float32Array,
  b: readonly number[] | Float32Array,
): number {
  const n = Math.min(a.length, b.length);
  if (n === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < n; i++) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  if (normA === 0 || normB === 0) return 0;
  return Math.max(0, Math.min(1, dot / (Math.sqrt(normA) * Math.sqrt(normB))));
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2);
}

export function scoreBm25Lite(
  queryTokens: readonly string[],
  docText: string,
  avgDocLen: number,
): number {
  if (queryTokens.length === 0) return 0;
  const docTokens = tokenize(docText);
  if (docTokens.length === 0) return 0;

  const tfMap = new Map<string, number>();
  for (const t of docTokens) {
    tfMap.set(t, (tfMap.get(t) ?? 0) + 1);
  }

  const k1 = 1.2;
  const b = 0.75;
  const lenNorm = 1 - b + b * (docTokens.length / Math.max(1, avgDocLen));
  let raw = 0;

  for (const q of queryTokens) {
    const tf = tfMap.get(q) ?? 0;
    if (tf > 0) {
      raw += (tf * (k1 + 1)) / (tf + k1 * lenNorm);
    }
  }

  return Math.min(1, raw / (queryTokens.length * 1.4));
}

export function computeRecencyScore(lastAccessedAt: Date, now: Date = new Date()): number {
  const ageDays = Math.max(0, (now.getTime() - lastAccessedAt.getTime()) / (24 * 60 * 60 * 1000));
  const decayed = Math.exp(-ageDays / 30);
  return Math.max(RECENCY_FLOOR, Math.min(1, decayed));
}

/**
 * 2-Stage Matryoshka ranker with optional 256-d Int8 K-means++ top-2 cluster pre-filtering:
 * - Stage 0 (optional): K-means++ top-2 cluster selection (~70-80% less vector math for 64+ facts)
 * - Stage 1: coarse 256-d int8 cosine -> top 15
 * - Stage 2: fine 768-d int8 cosine + BM25-lite + importance + recency (0.30 floor)
 * - Falls back cleanly to lexical + importance + recency if queryEmbedding is null
 */
export function rankHotFacts(
  facts: readonly HotFactEntry[],
  queryText: string,
  queryEmbedding: Float32Array | Int8Array | null,
  opts: RankOptions = {},
): RankedFact[] {
  if (facts.length === 0) return [];

  const coarseTopK = opts.coarseTopK ?? 15;
  const finalLimit = opts.finalLimit ?? LIMITS.MEMORY_V2.DELTA_MAX_FACTS;
  const now = opts.now ?? new Date();
  const queryTokens = tokenize(queryText);

  if (!queryEmbedding) {
    const avgDocLen =
      facts.reduce((sum, f) => sum + tokenize(f.text).length, 0) / Math.max(1, facts.length);
    return facts
      .map((f): RankedFact => {
        const lexicalScore = scoreBm25Lite(queryTokens, f.text, avgDocLen);
        const recencyScore = computeRecencyScore(f.lastAccessedAt, now);
        const score = lexicalScore * 0.55 + f.importance * 0.30 + recencyScore * 0.15;
        return {
          factId: f._id,
          text: f.text,
          kind: f.kind,
          scope: f.scope,
          score,
          semanticScore: 0,
          lexicalScore,
          recencyScore,
          importance: f.importance,
          mode: 'lexical_fallback',
        };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, finalLimit);
  }

  const queryInt8 =
    queryEmbedding instanceof Int8Array ? queryEmbedding : quantizeUnitVector(queryEmbedding);

  // Stage 0: Optional K-means++ top-2 cluster pre-filter
  let candidatePool: readonly HotFactEntry[] = facts;
  if (opts.centroidIndex && opts.centroidIndex.clusters.length > 0) {
    const sourcePool = opts.indexFactPool ?? facts;
    const idxs = selectTopClusterFactIndices(
      opts.centroidIndex,
      queryInt8,
      LIMITS.MEMORY_V2.KMEANS_TOP_CLUSTERS,
    );
    const filtered: HotFactEntry[] = [];
    for (const fi of idxs) {
      const f = sourcePool[fi];
      if (!f) continue;
      if (opts.isVisible && !opts.isVisible(f)) continue;
      filtered.push(f);
    }
    if (filtered.length > 0) {
      candidatePool = filtered;
    }
  }

  const avgDocLen =
    candidatePool.reduce((sum, f) => sum + tokenize(f.text).length, 0) /
    Math.max(1, candidatePool.length);

  // Stage 1: 256-d coarse funnel
  const coarseScored = candidatePool
    .map((f) => ({
      fact: f,
      coarse: f.embInt8 ? cosineInt8(queryInt8, f.embInt8, MRL_COARSE_DIMS) : 0,
    }))
    .sort((a, b) => b.coarse - a.coarse)
    .slice(0, coarseTopK);

  // Stage 2: 768-d fine rescore + hybrid blend
  return coarseScored
    .map(({ fact }): RankedFact => {
      const semanticScore = fact.embInt8
        ? cosineInt8(queryInt8, fact.embInt8, MRL_FINE_DIMS)
        : 0;
      const lexicalScore = scoreBm25Lite(queryTokens, fact.text, avgDocLen);
      const recencyScore = computeRecencyScore(fact.lastAccessedAt, now);
      const score =
        semanticScore * 0.60 +
        lexicalScore * 0.15 +
        fact.importance * 0.15 +
        recencyScore * 0.10;
      return {
        factId: fact._id,
        text: fact.text,
        kind: fact.kind,
        scope: fact.scope,
        score,
        semanticScore,
        lexicalScore,
        recencyScore,
        importance: fact.importance,
        mode: 'mrl_hybrid',
      };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, finalLimit);
}
