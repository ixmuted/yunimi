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
import type { MemoryCacheRegistry } from './memory.caches.js';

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
  ): Promise<UserMemoryProfile> {
    const now = new Date();
    const [existing, facts] = await Promise.all([
      this.memoryRepo.getProfile(userId),
      this.memoryRepo.findAllActiveFacts(userId),
    ]);

    const relationship = applyRelationshipDelta(
      existing?.relationship ?? defaultRelationship(now),
      delta,
      turnsIncrement,
      now,
    );

    const countsByKind: Partial<Record<MemoryFactKind, number>> = {};
    for (const f of facts) {
      countsByKind[f.kind] = (countsByKind[f.kind] ?? 0) + 1;
    }

    let card: string;
    try {
      card = await this.extractor.buildUserProfileCard(facts.slice(0, 25), relationship);
    } catch {
      card = facts
        .slice(0, 10)
        .map((f) => `- [${f.kind}] ${f.text}`)
        .join('\n')
        .slice(0, 900);
    }

    const profile: UserMemoryProfile = {
      _id: userId,
      card: card.slice(0, 1400),
      relationship,
      countsByKind,
      factsVersion: (existing?.factsVersion ?? 0) + 1,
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
