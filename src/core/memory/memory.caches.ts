import { LIMITS } from '../../config/limits.config.js';
import type {
  GuildMemberProfile,
  GuildMemoryDoc,
  GuildSocialEdge,
  MemoryFactKind,
  MemoryScope,
  UserMemoryProfile,
} from '../ports/memory.port.js';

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
}

export interface CacheStats {
  readonly entries: number;
  readonly usedBytes: number;
  readonly maxBytes: number;
  readonly nominalMaxBytes: number;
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

  shrink(): void {
    this.maxBytes = Math.max(1024, Math.floor(this.nominalMaxBytes / 2));
    while (this.usedBytes > this.maxBytes && this.map.size > 0) {
      const oldestKey = this.map.keys().next().value as K | undefined;
      if (oldestKey === undefined) break;
      const oldest = this.map.get(oldestKey);
      if (oldest) this.usedBytes -= oldest.bytes;
      this.map.delete(oldestKey);
    }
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

  constructor() {
    this.hotIndex = new BoundedByteLRU(
      LIMITS.MEMORY_V2.HOT_INDEX_CAP_BYTES,
      (_k, idx) =>
        128 +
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
  }

  shrinkAll(): void {
    this.hotIndex.shrink();
    this.profileCard.shrink();
    this.guildMemory.shrink();
    this.guildMember.shrink();
    this.socialEdge.shrink();
  }

  clearAll(): void {
    this.hotIndex.clear();
    this.profileCard.clear();
    this.guildMemory.clear();
    this.guildMember.clear();
    this.socialEdge.clear();
  }

  restoreAll(): void {
    this.hotIndex.restore();
    this.profileCard.restore();
    this.guildMemory.restore();
    this.guildMember.restore();
    this.socialEdge.restore();
  }

  totalUsedBytes(): number {
    return (
      this.hotIndex.stats().usedBytes +
      this.profileCard.stats().usedBytes +
      this.guildMemory.stats().usedBytes +
      this.guildMember.stats().usedBytes +
      this.socialEdge.stats().usedBytes
    );
  }

  snapshot() {
    return {
      hotIndex: this.hotIndex.stats(),
      profileCard: this.profileCard.stats(),
      guildMemory: this.guildMemory.stats(),
      guildMember: this.guildMember.stats(),
      socialEdge: this.socialEdge.stats(),
      totalUsedBytes: this.totalUsedBytes(),
    };
  }
}
