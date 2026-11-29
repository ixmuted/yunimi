import { LIMITS } from '../../config/limits.config.js';
import type { HotFactEntry } from './memory.caches.js';
import { cosineInt8, MRL_COARSE_DIMS, quantizeUnitVector } from './ranker.js';

export interface CentroidCluster {
  readonly centroid256: Int8Array;
  readonly factIndices: readonly number[];
}

export interface UserCentroidIndex {
  readonly clusters: readonly CentroidCluster[];
  readonly unclusteredIndices: readonly number[];
  readonly builtAtCount: number;
}

const yieldToEventLoop = (): Promise<void> =>
  new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Lightweight 256-d MRL Int8 K-means++ centroid index (~3 KB for 12 centroids).
 * Runs cooperatively with `setImmediate` yielding after every iteration so the
 * Discord gateway heartbeat and message handlers never stall.
 */
export async function buildCentroidIndexAsync(
  facts: readonly HotFactEntry[],
  random: () => number = Math.random,
): Promise<UserCentroidIndex | null> {
  if (facts.length < LIMITS.MEMORY_V2.KMEANS_MIN_FACTS) return null;

  const embeddedIndices: number[] = [];
  const unclusteredIndices: number[] = [];
  for (let i = 0; i < facts.length; i++) {
    const emb = facts[i]!.embInt8;
    if (emb && emb.length >= MRL_COARSE_DIMS) {
      embeddedIndices.push(i);
    } else {
      unclusteredIndices.push(i);
    }
  }

  if (embeddedIndices.length < LIMITS.MEMORY_V2.KMEANS_MIN_FACTS) return null;

  const k = Math.max(
    LIMITS.MEMORY_V2.KMEANS_MIN_CLUSTERS,
    Math.min(
      LIMITS.MEMORY_V2.KMEANS_MAX_CLUSTERS,
      Math.floor(Math.sqrt(embeddedIndices.length / 4)),
    ),
  );

  // 1. K-means++ seeding on 256-d int8 prefixes
  const centroids: Int8Array[] = [];
  const firstIdx = embeddedIndices[Math.floor(random() * embeddedIndices.length)]!;
  centroids.push(facts[firstIdx]!.embInt8!.slice(0, MRL_COARSE_DIMS));

  const minDistSq = new Float64Array(embeddedIndices.length);
  minDistSq.fill(Number.POSITIVE_INFINITY);

  for (let c = 1; c < k; c++) {
    const prevCentroid = centroids[c - 1]!;
    let totalWeight = 0;

    for (let j = 0; j < embeddedIndices.length; j++) {
      const vec = facts[embeddedIndices[j]!]!.embInt8!;
      const dist = 1 - cosineInt8(vec, prevCentroid, MRL_COARSE_DIMS);
      const dSq = dist * dist;
      if (dSq < minDistSq[j]!) minDistSq[j] = dSq;
      totalWeight += minDistSq[j]!;
    }

    let chosenPos = 0;
    if (totalWeight > 0) {
      let target = random() * totalWeight;
      for (let j = 0; j < embeddedIndices.length; j++) {
        target -= minDistSq[j]!;
        if (target <= 0) {
          chosenPos = j;
          break;
        }
      }
    } else {
      chosenPos = c % embeddedIndices.length;
    }

    centroids.push(facts[embeddedIndices[chosenPos]!]!.embInt8!.slice(0, MRL_COARSE_DIMS));
  }

  await yieldToEventLoop();

  // 2. Cooperative Lloyd iterations (max 8, early stop at < 2% reassignment)
  const assignments = new Int32Array(embeddedIndices.length);
  assignments.fill(-1);
  const scratch = new Int32Array(MRL_COARSE_DIMS);

  for (let iter = 0; iter < LIMITS.MEMORY_V2.KMEANS_MAX_ITERS; iter++) {
    let changed = 0;

    for (let j = 0; j < embeddedIndices.length; j++) {
      const vec = facts[embeddedIndices[j]!]!.embInt8!;
      let bestCluster = 0;
      let bestSim = -1;
      for (let c = 0; c < centroids.length; c++) {
        const sim = cosineInt8(vec, centroids[c]!, MRL_COARSE_DIMS);
        if (sim > bestSim) {
          bestSim = sim;
          bestCluster = c;
        }
      }
      if (assignments[j] !== bestCluster) {
        assignments[j] = bestCluster;
        changed += 1;
      }
    }

    // Recompute centroids in reusable Int32Array(256) scratch buffer
    for (let c = 0; c < centroids.length; c++) {
      scratch.fill(0);
      let count = 0;
      for (let j = 0; j < embeddedIndices.length; j++) {
        if (assignments[j] !== c) continue;
        const vec = facts[embeddedIndices[j]!]!.embInt8!;
        for (let d = 0; d < MRL_COARSE_DIMS; d++) {
          scratch[d] = scratch[d]! + vec[d]!;
        }
        count += 1;
      }
      if (count > 0) {
        const avg = new Float32Array(MRL_COARSE_DIMS);
        for (let d = 0; d < MRL_COARSE_DIMS; d++) {
          avg[d] = scratch[d]! / count;
        }
        centroids[c] = quantizeUnitVector(avg);
      }
    }

    await yieldToEventLoop();

    if (iter > 0 && changed / embeddedIndices.length < 0.02) {
      break;
    }
  }

  const grouped: number[][] = Array.from({ length: centroids.length }, () => []);
  for (let j = 0; j < embeddedIndices.length; j++) {
    const c = assignments[j]!;
    if (c >= 0 && c < grouped.length) {
      grouped[c]!.push(embeddedIndices[j]!);
    }
  }

  const clusters: CentroidCluster[] = [];
  for (let c = 0; c < centroids.length; c++) {
    if (grouped[c]!.length > 0) {
      clusters.push({
        centroid256: centroids[c]!,
        factIndices: grouped[c]!,
      });
    }
  }

  if (clusters.length === 0) return null;

  return {
    clusters,
    unclusteredIndices,
    builtAtCount: facts.length,
  };
}

/**
 * Scores queryInt8 against all K centroids (<= 12) and returns candidate fact indices
 * from the top `topClusters` (default 2) clusters plus any unclustered facts.
 */
export function selectTopClusterFactIndices(
  index: UserCentroidIndex,
  queryInt8: Int8Array,
  topClusters: number = LIMITS.MEMORY_V2.KMEANS_TOP_CLUSTERS,
): number[] {
  const scored = index.clusters
    .map((cluster, idx) => ({
      idx,
      sim: cosineInt8(queryInt8, cluster.centroid256, MRL_COARSE_DIMS),
    }))
    .sort((a, b) => b.sim - a.sim)
    .slice(0, Math.max(1, topClusters));

  const out: number[] = [];
  for (const s of scored) {
    const cl = index.clusters[s.idx]!;
    for (const fi of cl.factIndices) out.push(fi);
  }
  for (const fi of index.unclusteredIndices) {
    out.push(fi);
  }
  return out;
}
