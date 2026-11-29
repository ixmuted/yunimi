import type {
  GuildMemberProfile,
  GuildMemoryDoc,
  IGuildMemoryRepository,
} from '../../../core/ports/memory.port.js';
import type { MongoConnection } from '../mongo.connection.js';

export class MongoGuildMemoryRepository implements IGuildMemoryRepository {
  constructor(private readonly mongo: MongoConnection) {}

  async getGuildMemory(guildId: string): Promise<GuildMemoryDoc | null> {
    const db = this.mongo.getDb();
    if (!db) return null;
    return db.collection<GuildMemoryDoc>('guild_memory').findOne({ _id: guildId });
  }

  async upsertGuildMemory(doc: GuildMemoryDoc): Promise<void> {
    const db = this.mongo.getDb();
    if (!db) return;
    await db
      .collection<GuildMemoryDoc>('guild_memory')
      .replaceOne({ _id: doc._id }, doc, { upsert: true });
  }

  async deleteGuildMemory(guildId: string): Promise<void> {
    const db = this.mongo.getDb();
    if (!db) return;
    await db.collection<GuildMemoryDoc>('guild_memory').deleteOne({ _id: guildId });
  }

  async findMembersByIds(memberKeys: readonly string[]): Promise<GuildMemberProfile[]> {
    const db = this.mongo.getDb();
    if (!db || memberKeys.length === 0) return [];
    return db
      .collection<GuildMemberProfile>('guild_member_profiles')
      .find({ _id: { $in: [...memberKeys] } })
      .toArray();
  }

  async upsertMemberProfile(profile: GuildMemberProfile): Promise<void> {
    const db = this.mongo.getDb();
    if (!db) return;
    await db
      .collection<GuildMemberProfile>('guild_member_profiles')
      .replaceOne({ _id: profile._id }, profile, { upsert: true });
  }

  async deleteMemberProfile(guildId: string, userId: string): Promise<boolean> {
    const db = this.mongo.getDb();
    if (!db) return false;
    const res = await db
      .collection<GuildMemberProfile>('guild_member_profiles')
      .deleteOne({ _id: `${guildId}:${userId}` });
    return res.deletedCount > 0;
  }

  async deleteMembersForGuild(guildId: string): Promise<number> {
    const db = this.mongo.getDb();
    if (!db) return 0;
    const res = await db
      .collection<GuildMemberProfile>('guild_member_profiles')
      .deleteMany({ guildId });
    return res.deletedCount;
  }
}
