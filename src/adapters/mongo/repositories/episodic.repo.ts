import type {
  EpisodicSummaryDoc,
  IEpisodicRepository,
} from '../../../core/ports/memory.port.js';
import type { MongoConnection } from '../mongo.connection.js';

export class MongoEpisodicRepository implements IEpisodicRepository {
  constructor(private readonly mongo: MongoConnection) {}

  async insertEpisode(doc: EpisodicSummaryDoc): Promise<void> {
    const db = this.mongo.getDb();
    if (!db) return;
    await db.collection<EpisodicSummaryDoc>('memory_episodes').insertOne(doc);
  }

  async findRecentByConversation(
    conversationKey: string,
    limit: number,
    now: Date = new Date(),
  ): Promise<EpisodicSummaryDoc[]> {
    const db = this.mongo.getDb();
    if (!db) return [];
    return db
      .collection<EpisodicSummaryDoc>('memory_episodes')
      .find({
        conversationKey,
        expiresAt: { $gt: now },
      })
      .sort({ createdAt: -1 })
      .limit(limit)
      .toArray();
  }
}
