import { LIMITS } from '../../../config/limits.config.js';
import type {
  GuildSettings,
  GuildSettingsPatch,
  IGuildRepository,
} from '../../../core/ports/storage.port.js';
import type { MongoConnection } from '../mongo.connection.js';

interface GuildDoc {
  _id: string;
  schemaVersion: number;
  serverOverride: boolean;
  responseFormat: 'text' | 'v2_card';
  allowedChannels: string[];
  continuousChannels: string[];
  dailyQuotaLimit?: number;
  memoryAllowed?: boolean;
  serverMemoryEnabled?: boolean;
  serverChatHistory?: boolean;
  customPersonality?: string | null;
  fastMode?: boolean;
  updatedAt: Date;
}

export class MongoGuildRepository implements IGuildRepository {
  constructor(private readonly mongo: MongoConnection) {}

  async getById(guildId: string): Promise<GuildSettings | null> {
    const db = this.mongo.getDb();
    if (!db) return null;
    const doc = await db.collection<GuildDoc>('guilds').findOne({ _id: guildId });
    if (!doc) return null;
    return {
      guildId: doc._id,
      schemaVersion: doc.schemaVersion ?? 2,
      serverOverride: Boolean(doc.serverOverride),
      responseFormat: doc.responseFormat ?? 'text',
      allowedChannels: doc.allowedChannels ?? [],
      continuousChannels: doc.continuousChannels ?? [],
      dailyQuotaLimit: doc.dailyQuotaLimit ?? LIMITS.QUOTA.GUILD_DAILY_MESSAGES,
      memoryAllowed: doc.memoryAllowed ?? true,
      serverMemoryEnabled: Boolean(doc.serverMemoryEnabled ?? false),
      serverChatHistory: Boolean(doc.serverChatHistory ?? false),
      customPersonality: doc.customPersonality ?? null,
      fastMode: doc.fastMode ?? true,
      updatedAt: doc.updatedAt ?? new Date(),
    };
  }

  async upsert(guildId: string, patch: GuildSettingsPatch): Promise<GuildSettings> {
    const now = new Date();
    const existing = await this.getById(guildId);
    const merged: GuildSettings = {
      guildId,
      schemaVersion: 2,
      serverOverride: patch.serverOverride ?? existing?.serverOverride ?? false,
      responseFormat: patch.responseFormat ?? existing?.responseFormat ?? 'text',
      allowedChannels: patch.allowedChannels ?? existing?.allowedChannels ?? [],
      continuousChannels: patch.continuousChannels ?? existing?.continuousChannels ?? [],
      dailyQuotaLimit:
        patch.dailyQuotaLimit ?? existing?.dailyQuotaLimit ?? LIMITS.QUOTA.GUILD_DAILY_MESSAGES,
      memoryAllowed: patch.memoryAllowed ?? existing?.memoryAllowed ?? true,
      serverMemoryEnabled: patch.serverMemoryEnabled ?? existing?.serverMemoryEnabled ?? false,
      serverChatHistory: patch.serverChatHistory ?? existing?.serverChatHistory ?? false,
      customPersonality:
        patch.customPersonality !== undefined
          ? (patch.customPersonality ? patch.customPersonality.trim().slice(0, 500) : null)
          : (existing?.customPersonality ?? null),
      fastMode: patch.fastMode ?? existing?.fastMode ?? true,
      updatedAt: now,
    };

    const db = this.mongo.getDb();
    if (db) {
      await db.collection<GuildDoc>('guilds').updateOne(
        { _id: guildId },
        {
          $set: {
            schemaVersion: merged.schemaVersion,
            serverOverride: merged.serverOverride,
            responseFormat: merged.responseFormat,
            allowedChannels: merged.allowedChannels,
            continuousChannels: merged.continuousChannels,
            dailyQuotaLimit: merged.dailyQuotaLimit,
            memoryAllowed: merged.memoryAllowed,
            serverMemoryEnabled: merged.serverMemoryEnabled,
            serverChatHistory: Boolean(merged.serverChatHistory),
            customPersonality: merged.customPersonality ?? null,
            fastMode: merged.fastMode ?? true,
            updatedAt: now,
          },
        },
        { upsert: true },
      );
    }

    return merged;
  }
}
