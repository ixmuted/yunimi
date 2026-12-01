import type { Db } from 'mongodb';
import { LIMITS } from '../../../config/limits.config.js';
import type {
  ArchivedConversationMessage,
  ConversationMessage,
  ConversationScope,
  IConversationRepository,
} from '../../../core/ports/storage.port.js';
import { logger } from '../../../shared/logger.js';
import type { MongoConnection } from '../mongo.connection.js';

export interface ConversationDoc {
  _id: string;
  recentMessages: ConversationMessage[];
  updatedAt: Date;
}

export interface ConversationArchiveBucketDoc {
  conversationKey: string;
  scopeType: 'user' | 'guild';
  scopeId: string;
  channelId?: string;
  bucketSeq: number;
  count: number;
  firstTimestamp: Date;
  lastTimestamp: Date;
  messages: ConversationMessage[];
  updatedAt: Date;
}

export interface ParsedConversationKey {
  scopeType: 'user' | 'guild';
  scopeId: string;
  channelId?: string;
}

/**
 * Parses a Yunimi conversation key into its owner scope (`user` or `guild`) and optional channel ID.
 * Supported formats: `dm:<userId>`, `user:<userId>`, `guild:<guildId>:shared`, `guild:<guildId>:channel:<channelId>`.
 */
export function parseConversationKey(key: string): ParsedConversationKey {
  if (key.startsWith('dm:')) {
    return { scopeType: 'user', scopeId: key.slice(3) };
  }
  if (key.startsWith('user:')) {
    return { scopeType: 'user', scopeId: key.slice(5) };
  }
  if (key.startsWith('guild:')) {
    const parts = key.split(':');
    const guildId = parts[1] ?? key;
    if (parts[2] === 'channel' && parts[3]) {
      return { scopeType: 'guild', scopeId: guildId, channelId: parts[3] };
    }
    return { scopeType: 'guild', scopeId: guildId };
  }
  return { scopeType: 'user', scopeId: key };
}

function normalizeMessage(m: ConversationMessage): ConversationMessage {
  return {
    ...m,
    timestamp: m.timestamp instanceof Date ? m.timestamp : new Date(m.timestamp),
  };
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Appends messages into fixed-size bucket documents in `conversation_archive` (MongoDB Bucket Pattern).
 * Prevents ever hitting MongoDB's 16 MB BSON document limit even for multi-year server histories.
 */
export async function appendMessagesToArchive(
  db: Db,
  key: string,
  messages: readonly ConversationMessage[],
  bucketSize: number = LIMITS.CONTEXT.ARCHIVE_BUCKET_SIZE,
): Promise<void> {
  if (messages.length === 0) return;

  const col = db.collection<ConversationArchiveBucketDoc>('conversation_archive');
  const parsed = parseConversationKey(key);
  const normalized = messages.map(normalizeMessage);

  let offset = 0;
  while (offset < normalized.length) {
    const latest = await col
      .find({ conversationKey: key })
      .sort({ bucketSeq: -1 })
      .limit(1)
      .next();

    const now = new Date();
    if (latest && latest.count < bucketSize) {
      const remaining = bucketSize - latest.count;
      const chunk = normalized.slice(offset, offset + remaining);
      const lastTs = chunk[chunk.length - 1]!.timestamp;

      const updateRes = await col.updateOne(
        {
          conversationKey: key,
          bucketSeq: latest.bucketSeq,
          count: { $lte: bucketSize - chunk.length },
        },
        {
          $push: { messages: { $each: chunk } },
          $inc: { count: chunk.length },
          $max: { lastTimestamp: lastTs },
          $set: { updatedAt: now },
        },
      );

      if (updateRes.modifiedCount > 0) {
        offset += chunk.length;
        continue;
      }
      // Concurrent writer filled this bucket; loop will open the next bucket cleanly.
    }

    const nextSeq = latest ? latest.bucketSeq + 1 : 0;
    const chunk = normalized.slice(offset, offset + bucketSize);
    const firstTs = chunk[0]!.timestamp;
    const lastTs = chunk[chunk.length - 1]!.timestamp;

    try {
      await col.insertOne({
        conversationKey: key,
        scopeType: parsed.scopeType,
        scopeId: parsed.scopeId,
        ...(parsed.channelId ? { channelId: parsed.channelId } : {}),
        bucketSeq: nextSeq,
        count: chunk.length,
        firstTimestamp: firstTs,
        lastTimestamp: lastTs,
        messages: chunk,
        updatedAt: now,
      });
      offset += chunk.length;
    } catch (err: unknown) {
      const code = (err as { code?: number } | null)?.code;
      if (code === 11000) {
        // Race with another writer creating the same bucketSeq; retry loop.
        continue;
      }
      throw err;
    }
  }
}

export class MongoConversationRepository implements IConversationRepository {
  constructor(private readonly mongo: MongoConnection) {}

  async getRecent(
    key: string,
    limit: number = LIMITS.CONTEXT.MAX_RECENT_MESSAGES,
  ): Promise<ConversationMessage[]> {
    const db = this.mongo.getDb();
    if (!db) return [];

    try {
      const doc = await db.collection<ConversationDoc>('conversations').findOne({ _id: key });
      if (!doc?.recentMessages) return [];
      return doc.recentMessages.slice(-limit).map(normalizeMessage);
    } catch (err) {
      logger.warn({ err, key }, 'Failed to read conversation window; returning empty');
      return [];
    }
  }

  async append(
    key: string,
    messages: ConversationMessage[],
    maxWindow: number = LIMITS.CONTEXT.MAX_RECENT_MESSAGES,
  ): Promise<void> {
    const db = this.mongo.getDb();
    if (!db || messages.length === 0) return;

    try {
      await db.collection<ConversationDoc>('conversations').updateOne(
        { _id: key },
        {
          $push: {
            recentMessages: {
              $each: messages,
              $slice: -maxWindow,
            },
          },
          $set: { updatedAt: new Date() },
        },
        { upsert: true },
      );
    } catch (err) {
      logger.warn({ err, key }, 'Failed to append messages to conversation window');
    }

    try {
      await appendMessagesToArchive(db, key, messages);
    } catch (err) {
      logger.warn({ err, key }, 'Failed to append messages to permanent conversation archive');
    }
  }

  async clear(key: string): Promise<void> {
    const db = this.mongo.getDb();
    if (!db) return;
    await Promise.all([
      db.collection<ConversationDoc>('conversations').deleteOne({ _id: key }),
      db.collection<ConversationArchiveBucketDoc>('conversation_archive').deleteMany({
        conversationKey: key,
      }),
    ]);
  }

  async clearByPrefix(prefix: string): Promise<number> {
    const db = this.mongo.getDb();
    if (!db) return 0;
    const escaped = escapeRegex(prefix);
    const [windowRes, archiveRes] = await Promise.all([
      db.collection<ConversationDoc>('conversations').deleteMany({
        _id: { $regex: `^${escaped}` },
      }),
      db.collection<ConversationArchiveBucketDoc>('conversation_archive').deleteMany({
        conversationKey: { $regex: `^${escaped}` },
      }),
    ]);
    return windowRes.deletedCount + archiveRes.deletedCount;
  }

  async hasHistory(scope: ConversationScope): Promise<boolean> {
    const db = this.mongo.getDb();
    if (!db) return false;

    try {
      const archived = await db
        .collection<ConversationArchiveBucketDoc>('conversation_archive')
        .findOne(
          { scopeType: scope.scopeType, scopeId: scope.scopeId },
          { projection: { _id: 1 } },
        );
      if (archived) return true;

      // Fallback check for legacy rolling-window docs not yet backfilled
      const legacyFilter =
        scope.scopeType === 'user'
          ? { _id: { $in: [`dm:${scope.scopeId}`, `user:${scope.scopeId}`] } }
          : { _id: { $regex: `^${escapeRegex(`guild:${scope.scopeId}:`)}` } };
      const legacy = await db
        .collection<ConversationDoc>('conversations')
        .findOne(legacyFilter, { projection: { _id: 1, recentMessages: { $slice: 1 } } });
      return Boolean(legacy?.recentMessages && legacy.recentMessages.length > 0);
    } catch (err) {
      logger.warn({ err, scope }, 'Failed to check conversation history existence');
      return false;
    }
  }

  async *streamArchive(scope: ConversationScope): AsyncIterable<ArchivedConversationMessage> {
    const db = this.mongo.getDb();
    if (!db) return;

    const archiveCol = db.collection<ConversationArchiveBucketDoc>('conversation_archive');
    const cursor = archiveCol
      .find({ scopeType: scope.scopeType, scopeId: scope.scopeId })
      .sort({ firstTimestamp: 1, bucketSeq: 1 })
      .batchSize(LIMITS.CONTEXT.EXPORT_CURSOR_BATCH_SIZE);

    let yieldedAny = false;
    try {
      for await (const bucket of cursor) {
        for (const msg of bucket.messages ?? []) {
          yieldedAny = true;
          yield {
            ...normalizeMessage(msg),
            conversationKey: bucket.conversationKey,
            ...(bucket.channelId ? { channelId: bucket.channelId } : {}),
          };
        }
      }
    } finally {
      await cursor.close().catch(() => undefined);
    }

    if (yieldedAny) return;

    // Fallback for legacy pre-archive conversations still only in `conversations`
    const legacyFilter =
      scope.scopeType === 'user'
        ? { _id: { $in: [`dm:${scope.scopeId}`, `user:${scope.scopeId}`] } }
        : { _id: { $regex: `^${escapeRegex(`guild:${scope.scopeId}:`)}` } };
    const legacyCursor = db
      .collection<ConversationDoc>('conversations')
      .find(legacyFilter)
      .sort({ updatedAt: 1 })
      .batchSize(LIMITS.CONTEXT.EXPORT_CURSOR_BATCH_SIZE);

    try {
      for await (const doc of legacyCursor) {
        const parsed = parseConversationKey(doc._id);
        for (const msg of doc.recentMessages ?? []) {
          yield {
            ...normalizeMessage(msg),
            conversationKey: doc._id,
            ...(parsed.channelId ? { channelId: parsed.channelId } : {}),
          };
        }
      }
    } finally {
      await legacyCursor.close().catch(() => undefined);
    }
  }
}
