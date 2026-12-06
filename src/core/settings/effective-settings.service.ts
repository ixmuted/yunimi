import { LIMITS } from '../../config/limits.config.js';
import { LruCache } from '../../shared/lru-cache.js';
import { logger } from '../../shared/logger.js';
import type {
  GuildSettings,
  GuildSettingsPatch,
  IGuildRepository,
  IUserRepository,
  ResponseFormat,
  UserSettings,
  UserSettingsPatch,
} from '../ports/storage.port.js';

export interface EffectiveSettings {
  userId: string;
  guildId: string | null;
  timezone: string;
  responseFormat: ResponseFormat;
  continuousReply: boolean;
  crossContextEnabled: boolean;
  serverOverride: boolean;
  allowedChannels: string[];
  continuousChannels: string[];
  dailyGuildLimit: number;
  memoryEnabled: boolean;
  memoryShowFooter: boolean;
  serverMemoryEnabled: boolean;
  serverChatHistory: boolean;
  customPersonality: string | null;
  customGroqApiKey: string | null;
  customGeminiApiKey: string | null;
  fastMode: boolean;
}

const defaultUserSettings = (userId: string): UserSettings => ({
  userId,
  schemaVersion: 2,
  timezone: 'UTC',
  responseFormat: 'text',
  continuousReply: false,
  crossContextEnabled: false,
  memoryEnabled: false,
  memoryIncludeSensitive: false,
  memoryShowFooter: true,
  memoryVersion: 0,
  customPersonality: null,
  customGroqApiKey: null,
  customGeminiApiKey: null,
  fastMode: true,
  updatedAt: new Date(0),
});

const defaultGuildSettings = (guildId: string): GuildSettings => ({
  guildId,
  schemaVersion: 2,
  serverOverride: false,
  responseFormat: 'text',
  allowedChannels: [],
  continuousChannels: [],
  dailyQuotaLimit: LIMITS.QUOTA.GUILD_DAILY_MESSAGES,
  memoryAllowed: true,
  serverMemoryEnabled: false,
  serverChatHistory: false,
  customPersonality: null,
  fastMode: true,
  updatedAt: new Date(0),
});

export class EffectiveSettingsService {
  private readonly userCache: LruCache<string, UserSettings>;
  private readonly guildCache: LruCache<string, GuildSettings>;

  constructor(
    private readonly userRepo: IUserRepository,
    private readonly guildRepo: IGuildRepository,
  ) {
    this.userCache = new LruCache(
      LIMITS.CACHE.SETTINGS_MAX_ENTRIES,
      LIMITS.CACHE.SETTINGS_TTL_MS,
    );
    this.guildCache = new LruCache(
      LIMITS.CACHE.SETTINGS_MAX_ENTRIES,
      LIMITS.CACHE.SETTINGS_TTL_MS,
    );
  }

  async getUserSettings(userId: string): Promise<UserSettings> {
    const cached = this.userCache.get(userId);
    if (cached) return cached;

    try {
      const stored = await this.userRepo.getById(userId);
      const settings = stored ?? defaultUserSettings(userId);
      this.userCache.set(userId, settings);
      return settings;
    } catch (err) {
      logger.warn({ err, userId }, 'Failed to load user settings; using defaults');
      return defaultUserSettings(userId);
    }
  }

  async getGuildSettings(guildId: string): Promise<GuildSettings> {
    const cached = this.guildCache.get(guildId);
    if (cached) return cached;

    try {
      const stored = await this.guildRepo.getById(guildId);
      const settings = stored ?? defaultGuildSettings(guildId);
      this.guildCache.set(guildId, settings);
      return settings;
    } catch (err) {
      logger.warn({ err, guildId }, 'Failed to load guild settings; using defaults');
      return defaultGuildSettings(guildId);
    }
  }

  async updateUserSettings(
    userId: string,
    patch: UserSettingsPatch,
  ): Promise<UserSettings> {
    const updated = await this.userRepo.upsert(userId, patch);
    this.userCache.set(userId, updated);
    return updated;
  }

  async updateGuildSettings(
    guildId: string,
    patch: GuildSettingsPatch,
  ): Promise<GuildSettings> {
    const updated = await this.guildRepo.upsert(guildId, patch);
    this.guildCache.set(guildId, updated);
    return updated;
  }

  async resolveEffectiveSettings(
    userId: string,
    guildId: string | null,
  ): Promise<EffectiveSettings> {
    const [user, guild] = await Promise.all([
      this.getUserSettings(userId),
      guildId ? this.getGuildSettings(guildId) : Promise.resolve(null),
    ]);

    // P10 fix: one logical source of truth per toggle (privacy-safe: never turn memory on implicitly)
    const logicalUserMemory = Boolean(user.memoryEnabled);
    const crossContextEnabled = logicalUserMemory;
    const serverOverride = Boolean(guild?.serverOverride && !crossContextEnabled);
    const responseFormat: ResponseFormat =
      serverOverride && guild ? guild.responseFormat : user.responseFormat;
    const memoryAllowed = guild ? guild.memoryAllowed : true;
    const logicalServerMemory = Boolean(guild?.serverMemoryEnabled);
    const userFastMode = user.fastMode ?? true;
    const guildFastMode = guild ? (guild.fastMode ?? true) : true;
    const fastMode = guild?.serverOverride ? guildFastMode : userFastMode;

    return {
      userId,
      guildId,
      timezone: user.timezone || 'UTC',
      responseFormat,
      continuousReply: user.continuousReply,
      crossContextEnabled,
      serverOverride,
      allowedChannels: guild?.allowedChannels ?? [],
      continuousChannels: guild?.continuousChannels ?? [],
      dailyGuildLimit: guild?.dailyQuotaLimit ?? LIMITS.QUOTA.GUILD_DAILY_MESSAGES,
      memoryEnabled: Boolean(logicalUserMemory && memoryAllowed),
      memoryShowFooter: Boolean(user.memoryShowFooter),
      serverMemoryEnabled: logicalServerMemory,
      serverChatHistory: logicalServerMemory,
      customPersonality:
        serverOverride && guild?.customPersonality
          ? guild.customPersonality
          : (user.customPersonality ?? guild?.customPersonality ?? null),
      customGroqApiKey: user.customGroqApiKey ?? null,
      customGeminiApiKey: user.customGeminiApiKey ?? null,
      fastMode,
    };
  }

  async isChannelAllowed(guildId: string | null, channelId: string): Promise<boolean> {
    if (!guildId) return true;
    const guild = await this.getGuildSettings(guildId);
    if (guild.allowedChannels.length === 0) return true;
    return guild.allowedChannels.includes(channelId);
  }

  async isContinuousChannel(guildId: string | null, channelId: string): Promise<boolean> {
    if (!guildId) return false;
    const guild = await this.getGuildSettings(guildId);
    return guild.continuousChannels.includes(channelId);
  }

  sweepExpired(): number {
    return this.userCache.sweepExpired() + this.guildCache.sweepExpired();
  }

  clearCaches(): void {
    this.userCache.clear();
    this.guildCache.clear();
  }

  get cacheSize(): number {
    return this.userCache.size + this.guildCache.size;
  }
}
