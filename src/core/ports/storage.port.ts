export type ResponseFormat = 'text' | 'v2_card';

export interface ConversationMessage {
  role: 'user' | 'model';
  content: string;
  authorId?: string;
  authorName?: string;
  messageId?: string;
  timestamp: Date;
}

export interface UserSettings {
  userId: string;
  schemaVersion: number;
  timezone: string;
  responseFormat: ResponseFormat;
  continuousReply: boolean;
  crossContextEnabled?: boolean;
  memoryEnabled: boolean;
  memoryIncludeSensitive: boolean;
  memoryShowFooter: boolean;
  memoryVersion: number;
  customPersonality?: string | null;
  customGroqApiKey?: string | null;
  customGeminiApiKey?: string | null;
  fastMode?: boolean;
  updatedAt: Date;
}

export type UserSettingsPatch = Partial<
  Pick<
    UserSettings,
    | 'timezone'
    | 'responseFormat'
    | 'continuousReply'
    | 'crossContextEnabled'
    | 'memoryEnabled'
    | 'memoryIncludeSensitive'
    | 'memoryShowFooter'
    | 'memoryVersion'
    | 'customPersonality'
    | 'customGroqApiKey'
    | 'customGeminiApiKey'
    | 'fastMode'
  >
>;

export interface GuildSettings {
  guildId: string;
  schemaVersion: number;
  serverOverride: boolean;
  responseFormat: ResponseFormat;
  allowedChannels: string[];
  continuousChannels: string[];
  dailyQuotaLimit?: number;
  memoryAllowed: boolean;
  serverMemoryEnabled: boolean;
  serverChatHistory?: boolean;
  customPersonality?: string | null;
  fastMode?: boolean;
  updatedAt: Date;
}

export type GuildSettingsPatch = Partial<
  Pick<
    GuildSettings,
    | 'serverOverride'
    | 'responseFormat'
    | 'allowedChannels'
    | 'continuousChannels'
    | 'dailyQuotaLimit'
    | 'memoryAllowed'
    | 'serverMemoryEnabled'
    | 'serverChatHistory'
    | 'customPersonality'
    | 'fastMode'
  >
>;

export type UsageScopeType = 'user' | 'guild' | 'global';

export interface UsageDelta {
  date: string;
  scopeType: UsageScopeType;
  scopeId: string;
  msgCount?: number;
  inputTokens?: number;
  cachedTokens?: number;
  thoughtTokens?: number;
  outputTokens?: number;
  decisionTokens?: number;
  estimatedCostUsd?: number;
}

export interface DailyUsageSnapshot {
  date: string;
  scopeType: UsageScopeType;
  scopeId: string;
  msgCount: number;
  inputTokens: number;
  cachedTokens: number;
  thoughtTokens: number;
  outputTokens: number;
  decisionTokens: number;
  estimatedCostUsd: number;
}

export type AsyncJobType = 'batch' | 'flex' | 'background';

export type AsyncJobStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface AsyncJobDiscordRef {
  channelId: string;
  guildId: string | null;
  userId: string;
  messageId?: string;
}

export interface AsyncJobRecord {
  interactionId: string;
  type: AsyncJobType;
  status: AsyncJobStatus;
  discordRef: AsyncJobDiscordRef;
  webhookDedupeKeys: string[];
  resultText?: string;
  errorMessage?: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface ConversationScope {
  scopeType: 'user' | 'guild';
  scopeId: string;
}

export interface ArchivedConversationMessage extends ConversationMessage {
  conversationKey: string;
  channelId?: string;
}

export interface IConversationRepository {
  getRecent(key: string, limit?: number): Promise<ConversationMessage[]>;
  append(
    key: string,
    messages: ConversationMessage[],
    maxWindow?: number,
  ): Promise<void>;
  clear(key: string): Promise<void>;
  clearByPrefix(prefix: string): Promise<number>;
  hasHistory?(scope: ConversationScope): Promise<boolean>;
  streamArchive?(scope: ConversationScope): AsyncIterable<ArchivedConversationMessage>;
}

export interface IUserRepository {
  getById(userId: string): Promise<UserSettings | null>;
  upsert(userId: string, patch: UserSettingsPatch): Promise<UserSettings>;
}

export interface IGuildRepository {
  getById(guildId: string): Promise<GuildSettings | null>;
  upsert(guildId: string, patch: GuildSettingsPatch): Promise<GuildSettings>;
}

export interface IQuotaRepository {
  getDailyUsage(
    date: string,
    scopeType: UsageScopeType,
    scopeId: string,
  ): Promise<DailyUsageSnapshot | null>;
  getMonthlySpendUsd(yearMonth: string): Promise<number>;
  bulkIncrementUsage(deltas: UsageDelta[]): Promise<void>;
}

export interface IIdempotencyRepository {
  tryAcquire(key: string): Promise<boolean>;
  sweepCache(): number;
  clearCache(): void;
  getCacheSize(): number;
}

export interface IJobRepository {
  create(job: AsyncJobRecord): Promise<void>;
  getByInteractionId(interactionId: string): Promise<AsyncJobRecord | null>;
  claimWebhookDelivery(
    interactionId: string,
    dedupeKey: string,
  ): Promise<{ job: AsyncJobRecord | null; deduplicated: boolean }>;
  markCompleted(interactionId: string, resultText?: string): Promise<void>;
  markFailed(interactionId: string, errorMessage: string): Promise<void>;
}

export interface IUsageFlusher {
  enqueue(delta: UsageDelta): void;
  flush(): Promise<void>;
  start(): void;
  stop(): Promise<void>;
}
