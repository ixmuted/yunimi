import { randomUUID } from 'node:crypto';
import { LIMITS } from '../../config/limits.config.js';
import type {
  GuildMemberProfile,
  GuildMemoryDoc,
  GuildSharedFact,
  GuildSocialEdge,
  IGuildMemoryRepository,
  IMemoryRepository,
  ISocialGraphRepository,
  LiveMemberRoles,
  MemoryContext,
  SocialEdgeCandidate,
} from '../ports/memory.port.js';
import type { MemoryDeadline } from './deadline.js';
import type { MemoryCacheRegistry } from './memory.caches.js';
import { memoryMetrics } from './memory-metrics.js';
import type { ProfileCardService } from './profile-card.service.js';
import {
  canReadGuildLayer,
  canWriteGuildLayer,
  canonicalPairId,
  sanitizeFightTransition,
} from './scope.policy.js';

export interface GuildPrefetchInput {
  readonly ctx: MemoryContext;
  readonly serverMemoryEnabled: boolean;
  readonly mentionedUserIds: readonly string[];
  readonly replyToUserId?: string;
  readonly recentSpeakerIds: readonly string[];
  readonly liveRoles: readonly LiveMemberRoles[];
  readonly deadline?: MemoryDeadline;
}

export interface GuildPrefetchResult {
  readonly serverCard: string | null;
  readonly memberProfiles: readonly GuildMemberProfile[];
  readonly socialEdges: readonly GuildSocialEdge[];
  readonly hasActiveBeef: boolean;
}

export class GuildMemoryService {
  private readonly inflightGuild = new Map<string, Promise<GuildMemoryDoc | null>>();
  private readonly inflightMembers = new Map<string, Promise<Map<string, GuildMemberProfile>>>();
  private readonly inflightEdges = new Map<string, Promise<Map<string, GuildSocialEdge>>>();

  constructor(
    private readonly guildRepo: IGuildMemoryRepository,
    private readonly socialRepo: ISocialGraphRepository,
    private readonly memoryRepo: IMemoryRepository,
    private readonly caches: MemoryCacheRegistry,
    private readonly profileCards: ProfileCardService,
  ) {}

  warmUpGuild(guildId: string): void {
    if (!this.caches.guildMemory.has(guildId) && !this.caches.isNegativeMiss(`g:${guildId}`)) {
      void this.getOrLoadGuildDoc(guildId).catch(() => undefined);
    }
  }

  async prefetch(input: GuildPrefetchInput): Promise<GuildPrefetchResult> {
    if (input.ctx.kind !== 'guild') {
      return { serverCard: null, memberProfiles: [], socialEdges: [], hasActiveBeef: false };
    }

    const guildId = input.ctx.guildId;
    if (!input.serverMemoryEnabled) {
      const liveOnly: GuildMemberProfile[] = input.liveRoles.slice(0, 6).map((lr) => ({
        _id: `${guildId}:${lr.userId}`,
        guildId,
        userId: lr.userId,
        displayName: lr.displayName,
        rolesSnapshot: lr.roles.slice(0, LIMITS.MEMORY_V2.MAX_MEMBER_ROLES),
        badges: lr.badges,
        serverFacts: [],
        updatedAt: new Date(),
      }));
      return { serverCard: null, memberProfiles: liveOnly, socialEdges: [], hasActiveBeef: false };
    }

    const targetIds: string[] = [];
    const seen = new Set<string>([input.ctx.userId]);
    const pushTarget = (uid: string | undefined) => {
      if (!uid || seen.has(uid) || targetIds.length >= LIMITS.MEMORY_V2.MAX_PREFETCH_SOCIAL_PAIRS) {
        return;
      }
      seen.add(uid);
      targetIds.push(uid);
    };

    for (const m of input.mentionedUserIds) pushTarget(m);
    pushTarget(input.replyToUserId);
    for (const s of input.recentSpeakerIds.slice(0, 4)) pushTarget(s);

    const memberUserIds = [input.ctx.userId, ...targetIds].slice(
      0,
      LIMITS.MEMORY_V2.MAX_PREFETCH_MEMBERS,
    );
    const memberKeys = memberUserIds.map((u) => `${guildId}:${u}`);
    const pairIds = targetIds.map((u) => canonicalPairId(guildId, input.ctx.userId, u).id);

    const t0 = performance.now();
    const loadAll = Promise.all([
      this.getOrLoadGuildDoc(guildId),
      this.getOrLoadMembers(memberKeys),
      this.getOrLoadEdges(pairIds),
    ]);

    const [guildDoc, members, edges] = input.deadline
      ? await input.deadline.race(loadAll, () => {
          memoryMetrics.inc('deadlineHit');
          const cachedMembers = new Map<string, GuildMemberProfile>();
          for (const k of memberKeys) {
            const m = this.caches.guildMember.get(k);
            if (m) cachedMembers.set(k, m);
          }
          const cachedEdges = new Map<string, GuildSocialEdge>();
          for (const k of pairIds) {
            const e = this.caches.socialEdge.get(k);
            if (e) cachedEdges.set(k, e);
          }
          return [this.caches.guildMemory.get(guildId) ?? null, cachedMembers, cachedEdges] as const;
        })
      : await loadAll;
    memoryMetrics.recordStage('guild_load', performance.now() - t0);

    const liveMap = new Map(input.liveRoles.map((lr) => [lr.userId, lr]));
    const enrichedMembers: GuildMemberProfile[] = memberUserIds
      .map((uid) => {
        const key = `${guildId}:${uid}`;
        const stored = members.get(key);
        const live = liveMap.get(uid);
        if (!stored && !live) return null;
        return {
          _id: key,
          guildId,
          userId: uid,
          displayName: live?.displayName ?? stored?.displayName ?? uid,
          rolesSnapshot: live?.roles.length
            ? live.roles.slice(0, LIMITS.MEMORY_V2.MAX_MEMBER_ROLES)
            : (stored?.rolesSnapshot ?? []),
          badges: live?.badges.length ? live.badges : (stored?.badges ?? []),
          serverFacts: stored?.serverFacts ?? [],
          updatedAt: stored?.updatedAt ?? new Date(),
        };
      })
      .filter((m): m is GuildMemberProfile => m !== null);

    const edgeList = Array.from(edges.values());
    const hasActiveBeef = edgeList.some((e) => e.relationType === 'active_beef');

    return {
      serverCard: guildDoc?.card ?? null,
      memberProfiles: enrichedMembers,
      socialEdges: edgeList,
      hasActiveBeef,
    };
  }

  async addSharedFact(
    ctx: MemoryContext,
    guildId: string,
    text: string,
    category: GuildSharedFact['category'] = 'other',
    addedBy: string = ctx.userId,
  ): Promise<{ ok: boolean; error?: string; doc?: GuildMemoryDoc }> {
    const check = canWriteGuildLayer(ctx, guildId, text);
    if (!check.allowed) {
      return { ok: false, error: check.reason };
    }

    const existing = (await this.getOrLoadGuildDoc(guildId)) ?? {
      _id: guildId,
      card: '',
      facts: [],
      version: 0,
      updatedAt: new Date(),
    };

    if (existing.facts.length >= LIMITS.MEMORY_V2.MAX_GUILD_SHARED_FACTS) {
      return {
        ok: false,
        error: `Server memory is full (max ${LIMITS.MEMORY_V2.MAX_GUILD_SHARED_FACTS} facts). Forget one first.`,
      };
    }

    const newFact: GuildSharedFact = {
      id: randomUUID().slice(0, 8),
      text: text.trim().slice(0, 160),
      category,
      addedBy,
      updatedAt: new Date(),
    };
    const nextFacts = [...existing.facts, newFact];
    const card = await this.profileCards.rebuildGuildCard(guildId, nextFacts);

    await this.memoryRepo.appendAudit({
      _id: randomUUID(),
      guildId,
      actor: 'admin',
      action: 'guild_fact_add',
      targetId: newFact.id,
      summary: newFact.text.slice(0, 100),
      ts: new Date(),
    });

    return {
      ok: true,
      doc: {
        _id: guildId,
        card,
        facts: nextFacts,
        version: existing.version + 1,
        updatedAt: new Date(),
      },
    };
  }

  async removeSharedFact(guildId: string, target: string): Promise<boolean> {
    const existing = await this.getOrLoadGuildDoc(guildId);
    if (!existing || existing.facts.length === 0) return false;

    const indexNum = Number(target);
    let nextFacts: GuildSharedFact[];
    if (Number.isInteger(indexNum) && indexNum >= 1 && indexNum <= existing.facts.length) {
      nextFacts = existing.facts.filter((_, i) => i !== indexNum - 1);
    } else {
      const lower = target.toLowerCase();
      nextFacts = existing.facts.filter(
        (f) => f.id !== target && !f.text.toLowerCase().includes(lower),
      );
    }

    if (nextFacts.length === existing.facts.length) return false;
    await this.profileCards.rebuildGuildCard(guildId, nextFacts);
    return true;
  }

  async clearGuildMemory(guildId: string): Promise<void> {
    await Promise.all([
      this.guildRepo.deleteGuildMemory(guildId),
      this.guildRepo.deleteMembersForGuild(guildId),
      this.socialRepo.deleteEdgesForGuild(guildId),
    ]);
    this.caches.guildMemory.delete(guildId);
    await this.memoryRepo.appendAudit({
      _id: randomUUID(),
      guildId,
      actor: 'admin',
      action: 'guild_wipe',
      targetId: guildId,
      summary: 'Cleared guild memory, member server facts, and social graph',
      ts: new Date(),
    });
  }

  async upsertMemberServerFacts(
    ctx: MemoryContext,
    guildId: string,
    userId: string,
    displayName: string,
    newFacts: readonly string[],
    liveRoles?: LiveMemberRoles,
  ): Promise<GuildMemberProfile | null> {
    const cleanFacts = newFacts
      .filter((f) => canWriteGuildLayer(ctx, guildId, f).allowed)
      .map((f) => f.trim().slice(0, 120));
    if (cleanFacts.length === 0 && !liveRoles) return null;

    const key = `${guildId}:${userId}`;
    const existing = (await this.getOrLoadMembers([key])).get(key);
    const mergedFacts = Array.from(
      new Set([...(existing?.serverFacts ?? []), ...cleanFacts]),
    ).slice(-LIMITS.MEMORY_V2.MAX_MEMBER_SERVER_FACTS);

    const profile: GuildMemberProfile = {
      _id: key,
      guildId,
      userId,
      displayName: liveRoles?.displayName ?? displayName ?? existing?.displayName ?? userId,
      rolesSnapshot: liveRoles?.roles.length
        ? liveRoles.roles.slice(0, LIMITS.MEMORY_V2.MAX_MEMBER_ROLES)
        : (existing?.rolesSnapshot ?? []),
      badges: liveRoles?.badges.length ? liveRoles.badges : (existing?.badges ?? []),
      serverFacts: mergedFacts,
      updatedAt: new Date(),
    };

    await this.guildRepo.upsertMemberProfile(profile);
    this.caches.guildMember.set(key, profile);
    return profile;
  }

  async recordSocialEdgeUpdate(
    ctx: MemoryContext,
    guildId: string,
    candidate: SocialEdgeCandidate,
  ): Promise<GuildSocialEdge | null> {
    if (!canReadGuildLayer(guildId, ctx) || candidate.userA === candidate.userB) {
      return null;
    }
    const pair = canonicalPairId(guildId, candidate.userA, candidate.userB);
    const existing = (await this.getOrLoadEdges([pair.id])).get(pair.id) ?? null;

    const sanitized = sanitizeFightTransition(existing, candidate);
    if (!sanitized.allowed) return null;

    const now = new Date();
    const recentEvents = [
      ...(existing?.recentEvents ?? []),
      { ts: now, kind: candidate.event.kind, note: candidate.event.note.slice(0, 100) },
    ].slice(-LIMITS.MEMORY_V2.MAX_SOCIAL_EVENTS);

    const edge: GuildSocialEdge = {
      _id: pair.id,
      guildId,
      users: pair.users,
      relationType: sanitized.relationType,
      sentiment: sanitized.sentiment,
      summary: sanitized.summary,
      recentEvents,
      status: sanitized.status,
      confidence: Math.max(0.1, Math.min(1, candidate.confidence)),
      updatedAt: now,
      lastMentionedAt: now,
    };

    await this.socialRepo.upsertEdge(edge);
    this.caches.socialEdge.set(pair.id, edge);
    return edge;
  }

  async getGuildDoc(guildId: string): Promise<GuildMemoryDoc | null> {
    return this.getOrLoadGuildDoc(guildId);
  }

  async getMemberProfile(guildId: string, userId: string): Promise<GuildMemberProfile | null> {
    const key = `${guildId}:${userId}`;
    return (await this.getOrLoadMembers([key])).get(key) ?? null;
  }

  async deleteMemberProfile(guildId: string, userId: string): Promise<boolean> {
    const ok = await this.guildRepo.deleteMemberProfile(guildId, userId);
    this.caches.guildMember.delete(`${guildId}:${userId}`);
    return ok;
  }

  async getSocialEdge(
    guildId: string,
    userA: string,
    userB: string,
  ): Promise<GuildSocialEdge | null> {
    const pair = canonicalPairId(guildId, userA, userB);
    return (await this.getOrLoadEdges([pair.id])).get(pair.id) ?? null;
  }

  async deleteSocialEdge(guildId: string, userA: string, userB: string): Promise<boolean> {
    const pair = canonicalPairId(guildId, userA, userB);
    const ok = await this.socialRepo.deleteEdge(pair.id);
    this.caches.socialEdge.delete(pair.id);
    return ok;
  }

  private async getOrLoadGuildDoc(guildId: string): Promise<GuildMemoryDoc | null> {
    const cached = this.caches.guildMemory.get(guildId);
    if (cached) return cached;
    if (this.caches.isNegativeMiss(`g:${guildId}`)) return null;

    const existing = this.inflightGuild.get(guildId);
    if (existing) return existing;

    const p = this.guildRepo
      .getGuildMemory(guildId)
      .then((loaded) => {
        if (loaded) {
          this.caches.clearNegativeMiss(`g:${guildId}`);
          this.caches.guildMemory.set(guildId, loaded);
        } else {
          this.caches.markNegativeMiss(`g:${guildId}`);
        }
        return loaded;
      })
      .catch(() => null)
      .finally(() => {
        this.inflightGuild.delete(guildId);
      });
    this.inflightGuild.set(guildId, p);
    return p;
  }

  private async getOrLoadMembers(
    memberKeys: readonly string[],
  ): Promise<Map<string, GuildMemberProfile>> {
    const result = new Map<string, GuildMemberProfile>();
    const missing: string[] = [];

    for (const key of memberKeys) {
      const cached = this.caches.guildMember.get(key);
      if (cached) result.set(key, cached);
      else if (!this.caches.isNegativeMiss(`m:${key}`)) missing.push(key);
    }

    if (missing.length > 0) {
      const batchKey = missing.slice().sort().join(',');
      let p = this.inflightMembers.get(batchKey);
      if (!p) {
        p = this.guildRepo
          .findMembersByIds(missing)
          .then((loaded) => {
            const map = new Map<string, GuildMemberProfile>();
            const found = new Set<string>();
            for (const m of loaded) {
              found.add(m._id);
              this.caches.clearNegativeMiss(`m:${m._id}`);
              this.caches.guildMember.set(m._id, m);
              map.set(m._id, m);
            }
            for (const k of missing) {
              if (!found.has(k)) this.caches.markNegativeMiss(`m:${k}`);
            }
            return map;
          })
          .catch(() => new Map<string, GuildMemberProfile>())
          .finally(() => {
            this.inflightMembers.delete(batchKey);
          });
        this.inflightMembers.set(batchKey, p);
      }
      const loadedMap = await p;
      for (const [k, v] of loadedMap) result.set(k, v);
    }
    return result;
  }

  private async getOrLoadEdges(
    pairIds: readonly string[],
  ): Promise<Map<string, GuildSocialEdge>> {
    const result = new Map<string, GuildSocialEdge>();
    const missing: string[] = [];

    for (const id of pairIds) {
      const cached = this.caches.socialEdge.get(id);
      if (cached) result.set(id, cached);
      else if (!this.caches.isNegativeMiss(`e:${id}`)) missing.push(id);
    }

    if (missing.length > 0) {
      const batchKey = missing.slice().sort().join(',');
      let p = this.inflightEdges.get(batchKey);
      if (!p) {
        p = this.socialRepo
          .findEdgesByIds(missing)
          .then((loaded) => {
            const map = new Map<string, GuildSocialEdge>();
            const found = new Set<string>();
            for (const e of loaded) {
              found.add(e._id);
              this.caches.clearNegativeMiss(`e:${e._id}`);
              this.caches.socialEdge.set(e._id, e);
              map.set(e._id, e);
            }
            for (const id of missing) {
              if (!found.has(id)) this.caches.markNegativeMiss(`e:${id}`);
            }
            return map;
          })
          .catch(() => new Map<string, GuildSocialEdge>())
          .finally(() => {
            this.inflightEdges.delete(batchKey);
          });
        this.inflightEdges.set(batchKey, p);
      }
      const loadedMap = await p;
      for (const [k, v] of loadedMap) result.set(k, v);
    }
    return result;
  }
}
