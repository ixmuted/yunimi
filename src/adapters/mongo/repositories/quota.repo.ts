import type {
  DailyUsageSnapshot,
  IQuotaRepository,
  UsageDelta,
  UsageScopeType,
} from '../../../core/ports/storage.port.js';
import type { MongoConnection } from '../mongo.connection.js';

interface UsageDailyDoc {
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
  createdAt: Date;
  updatedAt: Date;
}

export class MongoQuotaRepository implements IQuotaRepository {
  constructor(private readonly mongo: MongoConnection) {}

  async getDailyUsage(
    date: string,
    scopeType: UsageScopeType,
    scopeId: string,
  ): Promise<DailyUsageSnapshot | null> {
    const db = this.mongo.getDb();
    if (!db) return null;

    const doc = await db.collection<UsageDailyDoc>('usage_daily').findOne({
      date,
      scopeType,
      scopeId,
    });
    if (!doc) return null;

    return {
      date: doc.date,
      scopeType: doc.scopeType,
      scopeId: doc.scopeId,
      msgCount: doc.msgCount ?? 0,
      inputTokens: doc.inputTokens ?? 0,
      cachedTokens: doc.cachedTokens ?? 0,
      thoughtTokens: doc.thoughtTokens ?? 0,
      outputTokens: doc.outputTokens ?? 0,
      decisionTokens: doc.decisionTokens ?? 0,
      estimatedCostUsd: doc.estimatedCostUsd ?? 0,
    };
  }

  async getMonthlySpendUsd(yearMonth: string): Promise<number> {
    const db = this.mongo.getDb();
    if (!db) return 0;

    const cursor = db.collection<UsageDailyDoc>('usage_daily').aggregate<{ total: number }>([
      {
        $match: {
          scopeType: 'global',
          scopeId: 'global',
          date: { $regex: `^${yearMonth}-` },
        },
      },
      { $group: { _id: null, total: { $sum: '$estimatedCostUsd' } } },
    ]);

    const first = await cursor.next();
    return first?.total ?? 0;
  }

  async bulkIncrementUsage(deltas: UsageDelta[]): Promise<void> {
    const db = this.mongo.getDb();
    if (!db || deltas.length === 0) return;

    const now = new Date();
    const ops = deltas.map((d) => ({
      updateOne: {
        filter: {
          date: d.date,
          scopeType: d.scopeType,
          scopeId: d.scopeId,
        },
        update: {
          $inc: {
            msgCount: d.msgCount ?? 0,
            inputTokens: d.inputTokens ?? 0,
            cachedTokens: d.cachedTokens ?? 0,
            thoughtTokens: d.thoughtTokens ?? 0,
            outputTokens: d.outputTokens ?? 0,
            decisionTokens: d.decisionTokens ?? 0,
            estimatedCostUsd: d.estimatedCostUsd ?? 0,
          },
          $set: { updatedAt: now },
          $setOnInsert: { createdAt: now },
        },
        upsert: true,
      },
    }));

    await db.collection<UsageDailyDoc>('usage_daily').bulkWrite(ops, { ordered: false });
  }
}
