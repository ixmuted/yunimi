import type {
  GuildSharedFact,
  IGuildMemoryRepository,
  IMemoryExtractorPort,
  IMemoryRepository,
  MemoryFactKind,
  RelationshipDelta,
  UserMemoryProfile,
  UserRelationshipState,
} from '../ports/memory.port.js';
import { LIMITS } from '../../config/limits.config.js';
import type { MemoryCacheRegistry } from './memory.caches.js';
import { memoryMetrics } from './memory-metrics.js';

export function defaultRelationship(now: Date = new Date()): UserRelationshipState {
  return {
    bondStage: 'stranger',
    vibe: 'friendly, concise Discord chat',
    insideJokes: [],
    milestones: [],
    stats: {
      totalTurns: 0,
      firstMetAt: now,
      lastSeenAt: now,
    },
  };
}

export function applyRelationshipDelta(
  current: UserRelationshipState,
  delta: RelationshipDelta | undefined,
  turnsIncrement: number,
  now: Date = new Date(),
): UserRelationshipState {
  const totalTurns = current.stats.totalTurns + turnsIncrement;
  let bondStage = delta?.bondStage ?? current.bondStage;
  if (!delta?.bondStage) {
    if (totalTurns >= 100) bondStage = 'bestie';
    else if (totalTurns >= 40) bondStage = 'close_friend';
    else if (totalTurns >= 15) bondStage = 'regular';
    else if (totalTurns >= 3) bondStage = 'acquaintance';
  }

  const insideJokes = Array.from(
    new Set([
      ...current.insideJokes,
      ...(delta?.addInsideJokes ?? []).map((s) => s.slice(0, 80)),
    ]),
  ).slice(-5);

  const milestones = Array.from(
    new Set([
      ...current.milestones,
      ...(delta?.addMilestones ?? []).map((s) => s.slice(0, 80)),
    ]),
  ).slice(-5);

  return {
    bondStage,
    roleLabel: (delta?.roleLabel ?? current.roleLabel)?.slice(0, 40),
    vibe: (delta?.vibe ?? current.vibe).slice(0, 100),
    insideJokes,
    milestones,
    stats: {
      totalTurns,
      firstMetAt: current.stats.firstMetAt,
      lastSeenAt: now,
    },
  };
}

export class ProfileCardService {
  constructor(
    private readonly memoryRepo: IMemoryRepository,
    private readonly guildRepo: IGuildMemoryRepository,
    private readonly extractor: IMemoryExtractorPort,
    private readonly caches: MemoryCacheRegistry,
  ) {}

  async rebuildUserProfile(
    userId: string,
    delta?: RelationshipDelta,
    turnsIncrement = 1,
    opts?: { factsChangedCount?: number; forceCardRebuild?: boolean },
  ): Promise<UserMemoryProfile> {
    const now = new Date();
    const existing = await this.memoryRepo.getProfile(userId);
    const relationship = applyRelationshipDelta(
      existing?.relationship ?? defaultRelationship(now),
      delta,
      turnsIncrement,
      now,
    );

    const changed = opts?.factsChangedCount ?? 0;
    const elapsedSinceBuild = existing?.builtAt
      ? now.getTime() - new Date(existing.builtAt).getTime()
      : Number.POSITIVE_INFINITY;
    const shouldRebuildCard =
      Boolean(opts?.forceCardRebuild) ||
      (changed > 0 &&
        (!existing?.card ||
          changed >= LIMITS.MEMORY_V2.CARD_REBUILD_MIN_CHANGES ||
          elapsedSinceBuild >= LIMITS.MEMORY_V2.CARD_REBUILD_MIN_INTERVAL_MS));

    // Zero-LLM fast path: update relationship stats without calling extractor or scanning all facts
    if (!shouldRebuildCard && existing) {
      const updated: UserMemoryProfile = {
        ...existing,
        relationship,
      };
      await this.memoryRepo.upsertProfile(updated);
      this.caches.profileCard.set(userId, updated);
      return updated;
    }

    const facts = await this.memoryRepo.findAllActiveFacts(userId);
    // P7 scope safety: persisted profile.card ONLY summarizes global-scoped facts (never guild-X or DM facts)
    const globalFacts = facts.filter((f) => f.scope.kind === 'global');

    const countsByKind: Partial<Record<MemoryFactKind, number>> = {};
    for (const f of facts) {
      countsByKind[f.kind] = (countsByKind[f.kind] ?? 0) + 1;
    }

    let card = '';
    if (globalFacts.length > 0) {
      try {
        memoryMetrics.inc('bgLlmCard');
        card = await this.extractor.buildUserProfileCard(globalFacts.slice(0, 25), relationship);
      } catch {
        card = globalFacts
          .slice(0, 10)
          .map((f) => `- [${f.kind}] ${f.text}`)
          .join('\n')
          .slice(0, 900);
      }
    }

    const profile: UserMemoryProfile = {
      _id: userId,
      card: card.slice(0, 1400),
      relationship,
      countsByKind,
      factsVersion: (existing?.factsVersion ?? 0) + (changed > 0 ? 1 : 0),
      builtAt: now,
    };

    await this.memoryRepo.upsertProfile(profile);
    this.caches.profileCard.set(userId, profile);
    return profile;
  }

  async rebuildGuildCard(guildId: string, facts: readonly GuildSharedFact[]): Promise<string> {
    let card: string;
    try {
      card = await this.extractor.buildGuildCard(facts);
    } catch {
      card = facts
        .slice(0, 15)
        .map((f) => `- [${f.category}] ${f.text}`)
        .join('\n')
        .slice(0, 750);
    }
    const now = new Date();
    const existing = await this.guildRepo.getGuildMemory(guildId);
    const updated = {
      _id: guildId,
      card: card.slice(0, 800),
      facts,
      version: (existing?.version ?? 0) + 1,
      updatedAt: now,
    };
    await this.guildRepo.upsertGuildMemory(updated);
    this.caches.guildMemory.set(guildId, updated);
    return updated.card;
  }
}
