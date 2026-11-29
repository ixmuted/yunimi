import type {
  GuildSocialEdge,
  ISocialGraphRepository,
} from '../../../core/ports/memory.port.js';
import type { MongoConnection } from '../mongo.connection.js';

export class MongoSocialGraphRepository implements ISocialGraphRepository {
  constructor(private readonly mongo: MongoConnection) {}

  async findEdgesByIds(pairIds: readonly string[]): Promise<GuildSocialEdge[]> {
    const db = this.mongo.getDb();
    if (!db || pairIds.length === 0) return [];
    return db
      .collection<GuildSocialEdge>('guild_social_edges')
      .find({ _id: { $in: [...pairIds] } })
      .toArray();
  }

  async upsertEdge(edge: GuildSocialEdge): Promise<void> {
    const db = this.mongo.getDb();
    if (!db) return;
    await db
      .collection<GuildSocialEdge>('guild_social_edges')
      .replaceOne({ _id: edge._id }, edge, { upsert: true });
  }

  async deleteEdge(pairId: string): Promise<boolean> {
    const db = this.mongo.getDb();
    if (!db) return false;
    const res = await db
      .collection<GuildSocialEdge>('guild_social_edges')
      .deleteOne({ _id: pairId });
    return res.deletedCount > 0;
  }

  async deleteEdgesForGuild(guildId: string): Promise<number> {
    const db = this.mongo.getDb();
    if (!db) return 0;
    const res = await db
      .collection<GuildSocialEdge>('guild_social_edges')
      .deleteMany({ guildId });
    return res.deletedCount;
  }
}
