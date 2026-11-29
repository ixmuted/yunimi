import { LIMITS } from '../../../config/limits.config.js';
import type {
  ConversationMessage,
  IConversationRepository,
} from '../../../core/ports/storage.port.js';
import { logger } from '../../../shared/logger.js';
import type { MongoConnection } from '../mongo.connection.js';

interface ConversationDoc {
  _id: string;
  recentMessages: ConversationMessage[];
  updatedAt: Date;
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
      return doc.recentMessages.slice(-limit).map((m) => ({
        ...m,
        timestamp: m.timestamp instanceof Date ? m.timestamp : new Date(m.timestamp),
      }));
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
  }

  async clear(key: string): Promise<void> {
    const db = this.mongo.getDb();
    if (!db) return;
    await db.collection<ConversationDoc>('conversations').deleteOne({ _id: key });
  }

  async clearByPrefix(prefix: string): Promise<number> {
    const db = this.mongo.getDb();
    if (!db) return 0;
    const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const res = await db
      .collection<ConversationDoc>('conversations')
      .deleteMany({ _id: { $regex: `^${escaped}` } });
    return res.deletedCount;
  }
}
