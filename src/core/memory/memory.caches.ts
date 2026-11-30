import { LIMITS } from '../../config/limits.config.js';
import type {
  EpisodicSummaryDoc,
  GuildMemberProfile,
  GuildMemoryDoc,
  GuildSocialEdge,
  MemoryFactKind,
  MemoryScope,
  UserMemoryProfile,
} from '../ports/memory.port.js';
import type { UserCentroidIndex } from './centroid-index.js';
import { memoryMetrics } from './memory-metrics.js';

export interface HotFactEntry {
  readonly _id: string;
  readonly kind: MemoryFactKind;
  readonly text: string;
  readonly scope: MemoryScope;
  readonly importance: number;
  readonly lastAccessedAt: Date;
  readonly embInt8: Int8Array | null;
}

export interface HotUserIndex {
  readonly userId: string;
  readonly facts: readonly HotFactEntry[];
  readonly loadedAt: number;
  /** True when L1 holds ALL active facts for this user (count < L1 cap), so L2 $vectorSearch is never needed. */
  readonly complete?: boolean;
  centroidIndex?: UserCentroidIndex | null;
}

export interface CachedQueryEmbedding {
  readonly vec: Int8Array;
  readonly expiresAt: number;
}

export interface CacheStats {
  readonly entries: number;
  readonly usedBytes: number;
  readonly maxBytes: number;
  readonly nominalMaxBytes: number;
}

export function normalizeQueryCacheKey(queryText: string): string {
  return queryText.trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 256);
}

export class BoundedByteLRU<K, V> {
  private readonly map = new Map<K, { value: V; bytes: number }>();
  private maxBytes: number;
  private usedBytes = 0;

  constructor(
    private readonly nominalMaxBytes: number,
    private readonly estimateBytes: (key: K, value: V) => number,
  ) {
    this.maxBytes = nominalMaxBytes;
  }

  get(key: K): V | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  has(key: K): boolean {
    return this.map.has(key);
  }

  set(key: K, value: V): void {
    const bytes = Math.max(64, this.estimateBytes(key, value));
    if (bytes > this.maxBytes) return;

    const existing = this.map.get(key);
    if (existing) {
      this.usedBytes -= existing.bytes;
      this.map.delete(key);
    }

    while (this.usedBytes + bytes > this.maxBytes && this.map.size > 0) {
      const oldestKey = this.map.keys().next().value as K | undefined;
      if (oldestKey === undefined) break;
      const oldest = this.map.get(oldestKey);
      if (oldest) this.usedBytes -= oldest.bytes;
      this.map.delete(oldestKey);
      memoryMetrics.inc('evictions');
    }

    this.map.set(key, { value, bytes });
    this.usedBytes += bytes;
  }

  delete(key: K): boolean {
    const existing = this.map.get(key);
    if (!existing) return false;
    this.usedBytes = Math.max(0, this.usedBytes - existing.bytes);
    return this.map.delete(key);
  }

  shrinkTo(fraction: number): void {
    const clamped = Math.max(0.05, Math.min(1, fraction));
    this.maxBytes = Math.max(1024, Math.floor(this.nominalMaxBytes * clamped));
    while (this.usedBytes > this.maxBytes && this.map.size > 0) {
      const oldestKey = this.map.keys().next().value as K | undefined;
      if (oldestKey === undefined) break;
      const oldest = this.map.get(oldestKey);
      if (oldest) this.usedBytes -= oldest.bytes;
      this.map.delete(oldestKey);
    }
  }

  shrink(): void {
    this.shrinkTo(0.5);
  }

  clear(): void {
    this.map.clear();
    this.usedBytes = 0;
  }

  restore(): void {
    this.maxBytes = this.nominalMaxBytes;
  }

  stats(): CacheStats {
    return {
      entries: this.map.size,
      usedBytes: this.usedBytes,
      maxBytes: this.maxBytes,
      nominalMaxBytes: this.nominalMaxBytes,
    };
  }
}

export class MemoryCacheRegistry {
  public readonly hotIndex: BoundedByteLRU<string, HotUserIndex>;
  public readonly profileCard: BoundedByteLRU<string, UserMemoryProfile>;
  public readonly guildMemory: BoundedByteLRU<string, GuildMemoryDoc>;
  public readonly guildMember: BoundedByteLRU<string, GuildMemberProfile>;
  public readonly socialEdge: BoundedByteLRU<string, GuildSocialEdge>;
  public readonly queryEmbedding: BoundedByteLRU<string, CachedQueryEmbedding>;
  public readonly episodicSummary: BoundedByteLRU<string, readonly EpisodicSummaryDoc[]>;
  /** Short-TTL negative-miss cache (60s) so empty member/edge/episodic lookups do 0 Mongo reads on warm turns. */
  private readonly negativeMisses = new Map<string, number>();

  constructor() {
    this.hotIndex = new BoundedByteLRU(
      LIMITS.MEMORY_V2.HOT_INDEX_CAP_BYTES,
      (_k, idx) =>
        128 +
        (idx.centroidIndex ? idx.centroidIndex.clusters.length * 288 : 0) +
        idx.facts.reduce(
          (acc, f) => acc + 128 + f.text.length * 2 + (f.embInt8?.byteLength ?? 0),
          0,
        ),
    );
    this.profileCard = new BoundedByteLRU(
      LIMITS.MEMORY_V2.PROFILE_CARD_CAP_BYTES,
      (_k, p) =>
        512 +
        p.card.length * 2 +
        p.relationship.vibe.length * 2 +
        p.relationship.insideJokes.join('').length * 2,
    );
    this.guildMemory = new BoundedByteLRU(
      LIMITS.MEMORY_V2.GUILD_MEMORY_CAP_BYTES,
      (_k, g) =>
        256 +
        g.card.length * 2 +
        g.facts.reduce((acc, f) => acc + 64 + f.text.length * 2, 0),
    );
    this.guildMember = new BoundedByteLRU(
      LIMITS.MEMORY_V2.GUILD_MEMBER_CAP_BYTES,
      (_k, m) =>
        256 +
        m.displayName.length * 2 +
        m.rolesSnapshot.join('').length * 2 +
        m.serverFacts.join('').length * 2,
    );
    this.socialEdge = new BoundedByteLRU(
      LIMITS.MEMORY_V2.SOCIAL_EDGE_CAP_BYTES,
      (_k, e) =>
        256 +
        e.summary.length * 2 +
        e.recentEvents.reduce((acc, ev) => acc + 48 + ev.note.length * 2, 0),
    );
    this.queryEmbedding = new BoundedByteLRU(
      LIMITS.MEMORY_V2.QUERY_EMBEDDING_CAP_BYTES,
      (k, entry) => 64 + k.length * 2 + entry.vec.byteLength,
    );
    this.episodicSummary = new BoundedByteLRU(
      LIMITS.MEMORY_V2.EPISODIC_CAP_BYTES,
      (k, docs) =>
        64 +
        k.length * 2 +
        docs.reduce(
          (acc, d) => acc + 96 + d.summary.length * 2 + d.topics.join('').length * 2,
          0,
        ),
    );
  }

  getCachedQueryEmbedding(queryText: string, now = Date.now()): Int8Array | undefined {
    const key = normalizeQueryCacheKey(queryText);
    if (!key) return undefined;
    const entry = this.queryEmbedding.get(key);
    if (!entry) return undefined;
    if (now > entry.expiresAt) {
      this.queryEmbedding.delete(key);
      return undefined;
    }
    return entry.vec;
  }

  setCachedQueryEmbedding(queryText: string, vec: Int8Array, now = Date.now()): void {
    const key = normalizeQueryCacheKey(queryText);
    if (!key) return;
    this.queryEmbedding.set(key, {
      vec,
      expiresAt: now + LIMITS.MEMORY_V2.QUERY_EMBEDDING_TTL_MS,
    });
  }

  isNegativeMiss(key: string, now = Date.now()): boolean {
    const exp = this.negativeMisses.get(key);
    if (exp === undefined) return false;
    if (now > exp) {
      this.negativeMisses.delete(key);
      return false;
    }
    return true;
  }

  markNegativeMiss(key: string, ttlMs = 60_000, now = Date.now()): void {
    if (this.negativeMisses.size >= 4_000) {
      const oldest = this.negativeMisses.keys().next().value as string | undefined;
      if (oldest !== undefined) this.negativeMisses.delete(oldest);
    }
    this.negativeMisses.set(key, now + ttlMs);
  }

  clearNegativeMiss(key: string): void {
    this.negativeMisses.delete(key);
  }

  /** Tier 1 (RSS >= 260 MB): Clear socialEdge & guildMemory; shrink guildMember, episodic, queryEmbedding 50%; keep hotIndex & profileCard. */
  shedTier1Warn(): void {
    this.negativeMisses.clear();
    this.socialEdge.clear();
    this.guildMemory.clear();
    this.guildMember.shrinkTo(0.5);
    this.episodicSummary.shrinkTo(0.5);
    this.queryEmbedding.shrinkTo(0.5);
  }

  /** Tier 2 (RSS >= 285 MB): Clear socialEdge, guildMemory, guildMember, queryEmbedding; shrink hotIndex & episodic 50%; keep L0 profileCard. */
  shedTier2High(): void {
    this.negativeMisses.clear();
    this.socialEdge.clear();
    this.guildMemory.clear();
    this.guildMember.clear();
    this.queryEmbedding.clear();
    this.hotIndex.shrinkTo(0.5);
    this.episodicSummary.shrinkTo(0.5);
  }

  /** Tier 3 (RSS >= 300 MB): Clear all secondary & hotIndex caches; shrink L0 profileCard to 25% (keeps hottest users' L0 cards). */
  shedTier3Critical(): void {
    this.negativeMisses.clear();
    this.socialEdge.clear();
    this.guildMemory.clear();
    this.guildMember.clear();
    this.queryEmbedding.clear();
    this.episodicSummary.clear();
    this.hotIndex.clear();
    this.profileCard.shrinkTo(0.25);
  }

  shrinkAll(): void {
    this.hotIndex.shrink();
    this.profileCard.shrink();
    this.guildMemory.shrink();
    this.guildMember.shrink();
    this.socialEdge.shrink();
    this.queryEmbedding.shrink();
    this.episodicSummary.shrink();
  }

  clearAll(): void {
    this.hotIndex.clear();
    this.profileCard.clear();
    this.guildMemory.clear();
    this.guildMember.clear();
    this.socialEdge.clear();
    this.queryEmbedding.clear();
    this.episodicSummary.clear();
  }

  restoreAll(): void {
    this.hotIndex.restore();
    this.profileCard.restore();
    this.guildMemory.restore();
    this.guildMember.restore();
    this.socialEdge.restore();
    this.queryEmbedding.restore();
    this.episodicSummary.restore();
  }

  totalUsedBytes(): number {
    return (
      this.hotIndex.stats().usedBytes +
      this.profileCard.stats().usedBytes +
      this.guildMemory.stats().usedBytes +
      this.guildMember.stats().usedBytes +
      this.socialEdge.stats().usedBytes +
      this.queryEmbedding.stats().usedBytes +
      this.episodicSummary.stats().usedBytes
    );
  }

  snapshot() {
    return {
      hotIndex: this.hotIndex.stats(),
      profileCard: this.profileCard.stats(),
      guildMemory: this.guildMemory.stats(),
      guildMember: this.guildMember.stats(),
      socialEdge: this.socialEdge.stats(),
      queryEmbedding: this.queryEmbedding.stats(),
      episodicSummary: this.episodicSummary.stats(),
      totalUsedBytes: this.totalUsedBytes(),
    };
  }
}
