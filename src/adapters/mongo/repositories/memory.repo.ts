import type { Document } from 'mongodb';
import type {
  IMemoryRepository,
  MemoryAuditEntry,
  MemoryFact,
  MemoryQueueItem,
  UserMemoryProfile,
  VectorScopeFilter,
  VectorSearchHit,
  VectorSearchParams,
} from '../../../core/ports/memory.port.js';
import { logger } from '../../../shared/logger.js';
import type { MongoConnection } from '../mongo.connection.js';

export const MEMORY_VECTOR_INDEX_NAME = 'memory_facts_vector_idx';

export const MEMORY_VECTOR_INDEX_DEFINITION = {
  fields: [
    {
      type: 'vector',
      path: 'emb.v',
      numDimensions: 768,
      similarity: 'cosine',
      quantization: 'scalar',
    },
    { type: 'filter', path: 'userId' },
    { type: 'filter', path: 'status' },
    { type: 'filter', path: 'scope.kind' },
    { type: 'filter', path: 'scope.guildId' },
  ],
} as const;

function buildMongoScopeFilter(filter: VectorScopeFilter): Document {
  const statusCond = Array.isArray(filter.status)
    ? { status: { $in: filter.status } }
    : { status: filter.status };

  if (filter.allowedScopeKinds.includes('dm')) {
    return { $and: [{ userId: filter.userId }, statusCond] };
  }

  return {
    $and: [
      { userId: filter.userId },
      statusCond,
      {
        $or: [
          { 'scope.kind': 'global' },
          {
            $and: [
              { 'scope.kind': 'guild' },
              { 'scope.guildId': filter.guildId ?? '__none__' },
            ],
          },
        ],
      },
    ],
  };
}

/**
 * MongoDB Memory v2 repository:
 * - NO TTL on `memory_facts` or `memory_profiles`
 * - Native MongoDB Atlas `$vectorSearch` (`memory_facts_vector_idx`, 768-d scalar quantization)
 * - 48h TTL strictly on `memory_queue`
 * - 5 MB capped collection for `memory_audit`
 */
export class MongoMemoryRepository implements IMemoryRepository {
  constructor(private readonly mongo: MongoConnection) {}

  async setupVectorIndex(): Promise<boolean> {
    const db = this.mongo.getDb();
    if (!db) return false;
    try {
      const col = db.collection('memory_facts');
      const existing = await col.listSearchIndexes(MEMORY_VECTOR_INDEX_NAME).toArray();
      if (existing.length > 0) return true;
      await col.createSearchIndex({
        name: MEMORY_VECTOR_INDEX_NAME,
        type: 'vectorSearch',
        definition: MEMORY_VECTOR_INDEX_DEFINITION,
      });
      return true;
    } catch (err) {
      logger.warn(
        { err },
        'Atlas createSearchIndex unavailable; L1 RAM + lexical fallback remains active',
      );
      return false;
    }
  }

  private readonly auditBuffer: MemoryAuditEntry[] = [];
  private auditTimer: NodeJS.Timeout | null = null;

  startAuditFlusher(intervalMs = 10_000): void {
    if (this.auditTimer) return;
    this.auditTimer = setInterval(() => {
      void this.flushAudits();
    }, intervalMs);
    this.auditTimer.unref();
  }

  async flushAudits(): Promise<void> {
    if (this.auditBuffer.length === 0) return;
    const db = this.mongo.getDb();
    if (!db) return;
    const batch = this.auditBuffer.splice(0, this.auditBuffer.length);
    await db
      .collection<MemoryAuditEntry>('memory_audit')
      .insertMany(batch, { ordered: false })
      .catch(() => undefined);
  }

  async stopAuditFlusher(): Promise<void> {
    if (this.auditTimer) {
      clearInterval(this.auditTimer);
      this.auditTimer = null;
    }
    await this.flushAudits();
  }

  /**
   * Phase 5 wire-transfer optimization:
   * When `embQ` (768-byte BinData) exists, strip the 9KB float `emb.v` array server-side
   * before sending over Atlas M0 network; old rows without `embQ` still return `emb.v` seamlessly.
   */
  async findActiveHotFacts(userId: string, limit: number): Promise<MemoryFact[]> {
    const db = this.mongo.getDb();
    if (!db) return [];
    return db
      .collection<MemoryFact>('memory_facts')
      .aggregate<MemoryFact>([
        { $match: { userId, status: 'active' } },
        { $sort: { importance: -1, lastAccessedAt: -1 } },
        { $limit: limit },
        {
          $project: {
            _id: 1,
            userId: 1,
            kind: 1,
            text: 1,
            scope: 1,
            importance: 1,
            confidence: 1,
            status: 1,
            embQ: 1,
            'emb.model': 1,
            'emb.dim': 1,
            'emb.v': {
              $cond: [{ $ifNull: ['$embQ', false] }, '$$REMOVE', '$emb.v'],
            },
            source: 1,
            validFrom: 1,
            accessCount: 1,
            lastAccessedAt: 1,
            createdAt: 1,
            updatedAt: 1,
          },
        },
      ])
      .toArray();
  }

  async findAllActiveFacts(userId: string): Promise<MemoryFact[]> {
    const db = this.mongo.getDb();
    if (!db) return [];
    return db
      .collection<MemoryFact>('memory_facts')
      .find({ userId, status: 'active' })
      .sort({ updatedAt: -1 })
      .toArray();
  }

  async findFactById(userId: string, factId: string): Promise<MemoryFact | null> {
    const db = this.mongo.getDb();
    if (!db) return null;
    return db.collection<MemoryFact>('memory_facts').findOne({ _id: factId, userId });
  }

  async vectorSearch(params: VectorSearchParams): Promise<VectorSearchHit[]> {
    const db = this.mongo.getDb();
    if (!db) return [];

    const pipeline: Document[] = [
      {
        $vectorSearch: {
          index: MEMORY_VECTOR_INDEX_NAME,
          path: 'emb.v',
          queryVector: [...params.queryVector],
          numCandidates: params.numCandidates,
          limit: params.limit,
          filter: buildMongoScopeFilter(params.filter),
        },
      },
      {
        $addFields: {
          vectorScore: { $meta: 'vectorSearchScore' },
        },
      },
    ];

    const docs = await db
      .collection<MemoryFact>('memory_facts')
      .aggregate<MemoryFact & { vectorScore?: number }>(pipeline)
      .toArray();

    return docs.map((d) => ({
      fact: d,
      score: typeof d.vectorScore === 'number' ? d.vectorScore : 0.5,
    }));
  }

  async lexicalSearch(
    filter: VectorScopeFilter,
    query: string,
    limit: number,
  ): Promise<MemoryFact[]> {
    const db = this.mongo.getDb();
    if (!db) return [];
    const escaped = query.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!escaped) return [];
    return db
      .collection<MemoryFact>('memory_facts')
      .find({
        ...buildMongoScopeFilter(filter),
        text: { $regex: escaped, $options: 'i' },
      })
      .sort({ importance: -1, lastAccessedAt: -1 })
      .limit(limit)
      .toArray();
  }

  async insertFact(fact: MemoryFact): Promise<void> {
    const db = this.mongo.getDb();
    if (!db) return;
    await db.collection<MemoryFact>('memory_facts').insertOne(fact);
  }

  async updateFact(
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
  ): Promise<void> {
    const db = this.mongo.getDb();
    if (!db) return;
    await db
      .collection<MemoryFact>('memory_facts')
      .updateOne({ _id: factId, userId }, { $set: patch });
  }

  async touchFacts(userId: string, factIds: readonly string[], accessedAt: Date): Promise<void> {
    const db = this.mongo.getDb();
    if (!db || factIds.length === 0) return;
    await db.collection<MemoryFact>('memory_facts').updateMany(
      { _id: { $in: [...factIds] }, userId },
      { $set: { lastAccessedAt: accessedAt }, $inc: { accessCount: 1 } },
    );
  }

  async batchTouchFacts(
    entries: readonly { userId: string; factIds: readonly string[] }[],
    accessedAt: Date,
  ): Promise<void> {
    const db = this.mongo.getDb();
    if (!db || entries.length === 0) return;
    const ops = entries
      .filter((e) => e.factIds.length > 0)
      .map((e) => ({
        updateMany: {
          filter: { _id: { $in: [...e.factIds] }, userId: e.userId },
          update: { $set: { lastAccessedAt: accessedAt }, $inc: { accessCount: 1 } },
        },
      }));
    if (ops.length > 0) {
      await db.collection<MemoryFact>('memory_facts').bulkWrite(ops, { ordered: false });
    }
  }

  async countActiveFacts(userId: string): Promise<number> {
    const db = this.mongo.getDb();
    if (!db) return 0;
    return db.collection<MemoryFact>('memory_facts').countDocuments({ userId, status: 'active' });
  }

  async markArchivedBatch(
    userId: string,
    factIds: readonly string[],
    consolidatedInto: string,
    now: Date,
  ): Promise<void> {
    const db = this.mongo.getDb();
    if (!db || factIds.length === 0) return;
    await db.collection<MemoryFact>('memory_facts').updateMany(
      { _id: { $in: [...factIds] }, userId },
      { $set: { status: 'archived', consolidatedInto, validTo: now, updatedAt: now } },
    );
  }

  async deleteFact(userId: string, factId: string): Promise<boolean> {
    const db = this.mongo.getDb();
    if (!db) return false;
    const res = await db
      .collection<MemoryFact>('memory_facts')
      .deleteOne({ _id: factId, userId });
    return res.deletedCount > 0;
  }

  async deleteAllForUser(userId: string): Promise<number> {
    const db = this.mongo.getDb();
    if (!db) return 0;
    const res = await db.collection<MemoryFact>('memory_facts').deleteMany({ userId });
    return res.deletedCount;
  }

  async getProfile(userId: string): Promise<UserMemoryProfile | null> {
    const db = this.mongo.getDb();
    if (!db) return null;
    return db.collection<UserMemoryProfile>('memory_profiles').findOne({ _id: userId });
  }

  async upsertProfile(profile: UserMemoryProfile): Promise<void> {
    const db = this.mongo.getDb();
    if (!db) return;
    await db
      .collection<UserMemoryProfile>('memory_profiles')
      .replaceOne({ _id: profile._id }, profile, { upsert: true });
  }

  async deleteProfile(userId: string): Promise<void> {
    const db = this.mongo.getDb();
    if (!db) return;
    await db.collection<UserMemoryProfile>('memory_profiles').deleteOne({ _id: userId });
  }

  async enqueueQueueBatch(items: readonly MemoryQueueItem[]): Promise<void> {
    const db = this.mongo.getDb();
    if (!db || items.length === 0) return;
    await db
      .collection<MemoryQueueItem>('memory_queue')
      .insertMany([...items], { ordered: false })
      .catch(() => undefined);
  }

  async leaseQueueBatch(limit: number): Promise<MemoryQueueItem[]> {
    const db = this.mongo.getDb();
    if (!db) return [];
    return db
      .collection<MemoryQueueItem>('memory_queue')
      .find({})
      .sort({ createdAt: 1 })
      .limit(limit)
      .toArray();
  }

  async ackQueueBatch(ids: readonly string[]): Promise<void> {
    const db = this.mongo.getDb();
    if (!db || ids.length === 0) return;
    await db
      .collection<MemoryQueueItem>('memory_queue')
      .deleteMany({ _id: { $in: [...ids] } });
  }

  async appendAudit(entry: MemoryAuditEntry): Promise<void> {
    if (this.auditBuffer.length >= 200) {
      this.auditBuffer.shift();
    }
    this.auditBuffer.push(entry);
    if (!this.auditTimer) {
      await this.flushAudits();
    }
  }
}
