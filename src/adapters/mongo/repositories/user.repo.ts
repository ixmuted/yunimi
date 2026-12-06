import type {
  IUserRepository,
  UserSettings,
  UserSettingsPatch,
} from '../../../core/ports/storage.port.js';
import type { ApiKeyCryptoService } from '../../../shared/api-key-crypto.js';
import type { MongoConnection } from '../mongo.connection.js';

interface UserDoc {
  _id: string;
  schemaVersion: number;
  timezone: string;
  responseFormat: 'text' | 'v2_card';
  continuousReply: boolean;
  crossContextEnabled?: boolean;
  memoryEnabled?: boolean;
  memoryIncludeSensitive?: boolean;
  memoryShowFooter?: boolean;
  memoryVersion?: number;
  customPersonality?: string | null;
  customGroqApiKey?: string | null;
  customGroqApiKeyHash?: string | null;
  customGeminiApiKey?: string | null;
  customGeminiApiKeyHash?: string | null;
  fastMode?: boolean;
  updatedAt: Date;
}

export class MongoUserRepository implements IUserRepository {
  constructor(
    private readonly mongo: MongoConnection,
    private readonly apiKeyCrypto?: ApiKeyCryptoService,
  ) {}

  async getById(userId: string): Promise<UserSettings | null> {
    const db = this.mongo.getDb();
    if (!db) return null;
    const doc = await db.collection<UserDoc>('users').findOne({ _id: userId });
    if (!doc) return null;
    return {
      userId: doc._id,
      schemaVersion: doc.schemaVersion ?? 2,
      timezone: doc.timezone ?? 'UTC',
      responseFormat: doc.responseFormat ?? 'text',
      continuousReply: Boolean(doc.continuousReply),
      crossContextEnabled: Boolean(doc.crossContextEnabled ?? false),
      memoryEnabled: Boolean(doc.memoryEnabled ?? false),
      memoryIncludeSensitive: Boolean(doc.memoryIncludeSensitive ?? false),
      memoryShowFooter: doc.memoryShowFooter ?? true,
      memoryVersion: doc.memoryVersion ?? 0,
      customPersonality: doc.customPersonality ?? null,
      customGroqApiKey: doc.customGroqApiKey
        ? (this.apiKeyCrypto?.decrypt(doc.customGroqApiKey, { userId: doc._id, provider: 'groq' }) ??
            (doc.customGroqApiKey.startsWith('v2:rsa2048:') ? null : doc.customGroqApiKey))
        : null,
      customGeminiApiKey: doc.customGeminiApiKey
        ? (this.apiKeyCrypto?.decrypt(doc.customGeminiApiKey, { userId: doc._id, provider: 'gemini' }) ??
            (doc.customGeminiApiKey.startsWith('v2:rsa2048:') ? null : doc.customGeminiApiKey))
        : null,
      fastMode: doc.fastMode ?? true,
      updatedAt: doc.updatedAt ?? new Date(),
    };
  }

  async upsert(userId: string, patch: UserSettingsPatch): Promise<UserSettings> {
    const now = new Date();
    const existing = await this.getById(userId);
    const merged: UserSettings = {
      userId,
      schemaVersion: 2,
      timezone: patch.timezone ?? existing?.timezone ?? 'UTC',
      responseFormat: patch.responseFormat ?? existing?.responseFormat ?? 'text',
      continuousReply: patch.continuousReply ?? existing?.continuousReply ?? false,
      crossContextEnabled: patch.crossContextEnabled ?? existing?.crossContextEnabled ?? false,
      memoryEnabled: patch.memoryEnabled ?? existing?.memoryEnabled ?? false,
      memoryIncludeSensitive:
        patch.memoryIncludeSensitive ?? existing?.memoryIncludeSensitive ?? false,
      memoryShowFooter: patch.memoryShowFooter ?? existing?.memoryShowFooter ?? true,
      memoryVersion: patch.memoryVersion ?? existing?.memoryVersion ?? 0,
      customPersonality:
        patch.customPersonality !== undefined
          ? (patch.customPersonality ? patch.customPersonality.trim().slice(0, 500) : null)
          : (existing?.customPersonality ?? null),
      customGroqApiKey:
        patch.customGroqApiKey !== undefined
          ? (patch.customGroqApiKey ? patch.customGroqApiKey.trim().slice(0, 256) : null)
          : (existing?.customGroqApiKey ?? null),
      customGeminiApiKey:
        patch.customGeminiApiKey !== undefined
          ? (patch.customGeminiApiKey ? patch.customGeminiApiKey.trim().slice(0, 256) : null)
          : (existing?.customGeminiApiKey ?? null),
      fastMode: patch.fastMode ?? existing?.fastMode ?? true,
      updatedAt: now,
    };

    const db = this.mongo.getDb();
    if (db) {
      await db.collection<UserDoc>('users').updateOne(
        { _id: userId },
        {
          $set: {
            schemaVersion: merged.schemaVersion,
            timezone: merged.timezone,
            responseFormat: merged.responseFormat,
            continuousReply: merged.continuousReply,
            crossContextEnabled: Boolean(merged.crossContextEnabled),
            memoryEnabled: merged.memoryEnabled,
            memoryIncludeSensitive: merged.memoryIncludeSensitive,
            memoryShowFooter: merged.memoryShowFooter,
            memoryVersion: merged.memoryVersion,
            customPersonality: merged.customPersonality ?? null,
            customGroqApiKey: merged.customGroqApiKey
              ? (this.apiKeyCrypto?.encrypt(merged.customGroqApiKey, { userId, provider: 'groq' }) ??
                  merged.customGroqApiKey)
              : null,
            customGroqApiKeyHash: merged.customGroqApiKey
              ? (this.apiKeyCrypto?.hashKey(merged.customGroqApiKey) ?? null)
              : null,
            customGeminiApiKey: merged.customGeminiApiKey
              ? (this.apiKeyCrypto?.encrypt(merged.customGeminiApiKey, { userId, provider: 'gemini' }) ??
                  merged.customGeminiApiKey)
              : null,
            customGeminiApiKeyHash: merged.customGeminiApiKey
              ? (this.apiKeyCrypto?.hashKey(merged.customGeminiApiKey) ?? null)
              : null,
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
