// Pure domain types & hexagonal ports for Memory v2 — ZERO external SDK imports.

export type MemoryScope =
  | { readonly kind: 'global' }
  | { readonly kind: 'dm' }
  | { readonly kind: 'guild'; readonly guildId: string };

export type MemoryContext =
  | { readonly kind: 'dm'; readonly userId: string }
  | { readonly kind: 'guild'; readonly userId: string; readonly guildId: string };

export type MemoryFactKind =
  | 'identity'
  | 'preference'
  | 'project'
  | 'relationship'
  | 'event'
  | 'skill'
  | 'constraint'
  | 'other';

export type MemoryFactStatus = 'active' | 'superseded' | 'archived' | 'deleted';

export interface MemoryFactSource {
  readonly origin: 'auto_extract' | 'explicit_tool' | 'consolidation' | 'admin';
  readonly channelId?: string;
  readonly guildId?: string;
  readonly messageId?: string;
  readonly excerpt?: string;
  readonly recordedAt: Date;
}

export interface MemoryEmbedding {
  readonly model: 'gemini-embedding-2';
  readonly dim: 768;
  readonly v: readonly number[];
}

export interface MemoryFact {
  readonly _id: string;
  readonly userId: string;
  readonly kind: MemoryFactKind;
  readonly text: string;
  readonly scope: MemoryScope;
  readonly importance: number;
  readonly confidence: number;
  readonly status: MemoryFactStatus;
  readonly emb?: MemoryEmbedding;
  /** Compact 768-byte int8 quantized embedding (BinData) to avoid transferring 9KB float arrays on hot-load. */
  readonly embQ?: Uint8Array;
  readonly source: MemoryFactSource;
  readonly validFrom: Date;
  readonly validTo?: Date;
  readonly supersededBy?: string;
  readonly consolidatedInto?: string;
  readonly accessCount: number;
  readonly lastAccessedAt: Date;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface UserRelationshipState {
  readonly bondStage: 'stranger' | 'acquaintance' | 'regular' | 'close_friend' | 'bestie';
  readonly roleLabel?: string;
  readonly vibe: string;
  readonly insideJokes: readonly string[];
  readonly milestones: readonly string[];
  readonly stats: {
    readonly totalTurns: number;
    readonly firstMetAt: Date;
    readonly lastSeenAt: Date;
  };
}

export interface UserMemoryProfile {
  readonly _id: string;
  readonly card: string;
  readonly relationship: UserRelationshipState;
  readonly countsByKind: Readonly<Partial<Record<MemoryFactKind, number>>>;
  readonly factsVersion: number;
  readonly builtAt: Date;
}

export interface GuildSharedFact {
  readonly id: string;
  readonly text: string;
  readonly category: 'theme' | 'rule' | 'slang' | 'event' | 'channel' | 'bot_role' | 'other';
  readonly addedBy: string;
  readonly updatedAt: Date;
}

export interface GuildMemoryDoc {
  readonly _id: string;
  readonly card: string;
  readonly facts: readonly GuildSharedFact[];
  readonly version: number;
  readonly updatedAt: Date;
}

export type GuildMemberBadge = 'Owner' | 'Admin' | 'Mod' | 'Booster';

export interface LiveMemberRoles {
  readonly userId: string;
  readonly displayName: string;
  readonly roles: readonly string[];
  readonly badges: readonly GuildMemberBadge[];
}

export interface GuildMemberProfile {
  readonly _id: string;
  readonly guildId: string;
  readonly userId: string;
  readonly displayName: string;
  readonly rolesSnapshot: readonly string[];
  readonly badges: readonly GuildMemberBadge[];
  readonly serverFacts: readonly string[];
  readonly updatedAt: Date;
}

export type SocialRelationType =
  | 'friends'
  | 'teammates'
  | 'playful_roasting'
  | 'rivals'
  | 'active_beef'
  | 'resolved_conflict'
  | 'neutral';

export type SocialEventKind = 'fight' | 'makeup' | 'collab' | 'banter';

export interface SocialEdgeEvent {
  readonly ts: Date;
  readonly kind: SocialEventKind;
  readonly note: string;
}

export interface GuildSocialEdge {
  readonly _id: string;
  readonly guildId: string;
  readonly users: readonly [string, string];
  readonly relationType: SocialRelationType;
  readonly sentiment: number;
  readonly summary: string;
  readonly recentEvents: readonly SocialEdgeEvent[];
  readonly status: 'active' | 'cooled_down';
  readonly confidence: number;
  readonly updatedAt: Date;
  readonly lastMentionedAt: Date;
}

export interface MemoryQueueItem {
  readonly _id: string;
  readonly userId: string;
  readonly guildId?: string;
  readonly channelId: string;
  readonly messageId?: string;
  readonly authorDisplayName: string;
  readonly authorText: string;
  readonly assistantText?: string;
  readonly mentionedUserIds: readonly string[];
  readonly replyToUserId?: string;
  readonly recentSpeakerIds: readonly string[];
  readonly liveRoles: readonly LiveMemberRoles[];
  readonly userMemoryEnabled: boolean;
  readonly serverMemoryEnabled: boolean;
  readonly createdAt: Date;
}

export interface MemoryAuditEntry {
  readonly _id: string;
  readonly userId?: string;
  readonly guildId?: string;
  readonly actor: 'user' | 'admin' | 'system';
  readonly action:
    | 'fact_add'
    | 'fact_update'
    | 'fact_supersede'
    | 'fact_archive'
    | 'fact_delete'
    | 'user_wipe'
    | 'relationship_reset'
    | 'guild_fact_add'
    | 'guild_fact_delete'
    | 'guild_wipe'
    | 'member_update'
    | 'social_update';
  readonly targetId: string;
  readonly summary: string;
  readonly ts: Date;
}

export interface VectorScopeFilter {
  readonly userId: string;
  readonly status: 'active' | readonly MemoryFactStatus[];
  readonly allowedScopeKinds: readonly ('global' | 'dm' | 'guild')[];
  readonly guildId?: string;
}

export interface VectorSearchParams {
  readonly queryVector: readonly number[];
  readonly filter: VectorScopeFilter;
  readonly numCandidates: number;
  readonly limit: number;
}

export interface VectorSearchHit {
  readonly fact: MemoryFact;
  readonly score: number;
}

export interface IMemoryRepository {
  findActiveHotFacts(userId: string, limit: number): Promise<MemoryFact[]>;
  findAllActiveFacts(userId: string): Promise<MemoryFact[]>;
  findFactById(userId: string, factId: string): Promise<MemoryFact | null>;
  vectorSearch(params: VectorSearchParams): Promise<VectorSearchHit[]>;
  lexicalSearch(filter: VectorScopeFilter, query: string, limit: number): Promise<MemoryFact[]>;
  insertFact(fact: MemoryFact): Promise<void>;
  updateFact(
    userId: string,
    factId: string,
    patch: Partial<
      Pick<
        MemoryFact,
        | 'text'
        | 'kind'
        | 'importance'
        | 'confidence'
        | 'status'
        | 'emb'
        | 'validTo'
        | 'supersededBy'
        | 'consolidatedInto'
        | 'updatedAt'
      >
    >,
  ): Promise<void>;
  touchFacts(userId: string, factIds: readonly string[], accessedAt: Date): Promise<void>;
  batchTouchFacts?(
    entries: readonly { userId: string; factIds: readonly string[] }[],
    accessedAt: Date,
  ): Promise<void>;
  countActiveFacts(userId: string): Promise<number>;
  markArchivedBatch(
    userId: string,
    factIds: readonly string[],
    consolidatedInto: string,
    now: Date,
  ): Promise<void>;
  deleteFact(userId: string, factId: string): Promise<boolean>;
  deleteAllForUser(userId: string): Promise<number>;

  getProfile(userId: string): Promise<UserMemoryProfile | null>;
  upsertProfile(profile: UserMemoryProfile): Promise<void>;
  deleteProfile(userId: string): Promise<void>;

  enqueueQueueBatch(items: readonly MemoryQueueItem[]): Promise<void>;
  leaseQueueBatch(limit: number): Promise<MemoryQueueItem[]>;
  ackQueueBatch(ids: readonly string[]): Promise<void>;
  appendAudit(entry: MemoryAuditEntry): Promise<void>;
}

export interface IGuildMemoryRepository {
  getGuildMemory(guildId: string): Promise<GuildMemoryDoc | null>;
  upsertGuildMemory(doc: GuildMemoryDoc): Promise<void>;
  deleteGuildMemory(guildId: string): Promise<void>;

  findMembersByIds(memberKeys: readonly string[]): Promise<GuildMemberProfile[]>;
  upsertMemberProfile(profile: GuildMemberProfile): Promise<void>;
  deleteMemberProfile(guildId: string, userId: string): Promise<boolean>;
  deleteMembersForGuild(guildId: string): Promise<number>;
}

export interface ISocialGraphRepository {
  findEdgesByIds(pairIds: readonly string[]): Promise<GuildSocialEdge[]>;
  upsertEdge(edge: GuildSocialEdge): Promise<void>;
  deleteEdge(pairId: string): Promise<boolean>;
  deleteEdgesForGuild(guildId: string): Promise<number>;
}

export interface EmbeddingInput {
  readonly id: string;
  readonly text: string;
  readonly instruction?: string;
}

export interface IEmbeddingPort {
  readonly model: 'gemini-embedding-2';
  readonly dimensions: 768;
  embedQuery(text: string): Promise<Float32Array | null>;
  embedDocuments(inputs: readonly EmbeddingInput[]): Promise<ReadonlyMap<string, Float32Array>>;
}

export interface ExtractedFactCandidate {
  readonly kind: MemoryFactKind;
  readonly text: string;
  readonly scope: MemoryScope;
  readonly importance: number;
  readonly confidence: number;
}

export interface RelationshipDelta {
  readonly bondStage?: UserRelationshipState['bondStage'];
  readonly roleLabel?: string;
  readonly vibe?: string;
  readonly addInsideJokes?: readonly string[];
  readonly addMilestones?: readonly string[];
}

export interface MemberFactCandidate {
  readonly userId: string;
  readonly displayName: string;
  readonly fact: string;
}

export interface SocialEdgeCandidate {
  readonly userA: string;
  readonly userB: string;
  readonly relationType: SocialRelationType;
  readonly sentiment: number;
  readonly summary: string;
  readonly event: { readonly kind: SocialEventKind; readonly note: string };
  readonly confidence: number;
}

export interface BatchExtractionInput {
  readonly turns: readonly MemoryQueueItem[];
  readonly existingRelationship?: UserRelationshipState;
  readonly extractUserMemory: boolean;
  readonly extractGuildSocial: boolean;
}

export interface ExtractedEpisodeSummary {
  readonly summary: string;
  readonly topics: readonly string[];
}

export interface EpisodicSummaryDoc {
  readonly _id: string;
  readonly conversationKey: string;
  readonly userId: string;
  readonly guildId: string | null;
  readonly summary: string;
  readonly topics: readonly string[];
  readonly createdAt: Date;
  readonly expiresAt: Date;
}

export interface IEpisodicRepository {
  insertEpisode(doc: EpisodicSummaryDoc): Promise<void>;
  findRecentByConversation(
    conversationKey: string,
    limit: number,
    now?: Date,
  ): Promise<EpisodicSummaryDoc[]>;
}

export interface BatchExtractionResult {
  readonly userFacts: readonly ExtractedFactCandidate[];
  readonly relationshipDelta?: RelationshipDelta;
  readonly guildFacts: readonly Pick<GuildSharedFact, 'text' | 'category'>[];
  readonly memberFacts: readonly MemberFactCandidate[];
  readonly socialEdges: readonly SocialEdgeCandidate[];
  readonly episodeSummary?: ExtractedEpisodeSummary;
}

export interface GrayZonePair {
  readonly candidateId: string;
  readonly candidate: ExtractedFactCandidate;
  readonly nearestExisting: Pick<MemoryFact, '_id' | 'text' | 'kind' | 'scope' | 'validFrom'>;
  readonly similarity: number;
}

export type ReconcileAction = 'ADD' | 'UPDATE' | 'SUPERSEDE' | 'NOOP';

export interface ReconcileDecision {
  readonly candidateId: string;
  readonly action: ReconcileAction;
  readonly targetFactId?: string;
  readonly mergedText?: string;
}

export interface ConsolidationClusterOutput {
  readonly sourceFactIds: readonly string[];
  readonly rolledUpFact: ExtractedFactCandidate;
}

export interface IMemoryExtractorPort {
  extractFromBatch(input: BatchExtractionInput): Promise<BatchExtractionResult>;
  reconcileGrayZone(pairs: readonly GrayZonePair[]): Promise<readonly ReconcileDecision[]>;
  buildUserProfileCard(
    facts: readonly MemoryFact[],
    relationship: UserRelationshipState,
  ): Promise<string>;
  buildGuildCard(facts: readonly GuildSharedFact[]): Promise<string>;
  consolidateFacts(facts: readonly MemoryFact[]): Promise<readonly ConsolidationClusterOutput[]>;
}
