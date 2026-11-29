import type { AsyncJobRecord, IJobRepository } from '../../../core/ports/storage.port.js';
import type { MongoConnection } from '../mongo.connection.js';

export class MongoJobRepository implements IJobRepository {
  constructor(private readonly mongo: MongoConnection) {}

  async create(job: AsyncJobRecord): Promise<void> {
    const db = this.mongo.getDb();
    if (!db) return;
    await db.collection<AsyncJobRecord>('jobs').insertOne(job);
  }

  async getByInteractionId(interactionId: string): Promise<AsyncJobRecord | null> {
    const db = this.mongo.getDb();
    if (!db) return null;
    return db.collection<AsyncJobRecord>('jobs').findOne({ interactionId });
  }

  async claimWebhookDelivery(
    interactionId: string,
    dedupeKey: string,
  ): Promise<{ job: AsyncJobRecord | null; deduplicated: boolean }> {
    const db = this.mongo.getDb();
    if (!db) return { job: null, deduplicated: false };

    const col = db.collection<AsyncJobRecord>('jobs');
    const existing = await col.findOne({ interactionId });
    if (!existing) {
      return { job: null, deduplicated: false };
    }

    if (existing.webhookDedupeKeys.includes(dedupeKey)) {
      return { job: existing, deduplicated: true };
    }

    const res = await col.updateOne(
      { interactionId, webhookDedupeKeys: { $ne: dedupeKey } },
      {
        $addToSet: { webhookDedupeKeys: dedupeKey },
        $set: { updatedAt: new Date() },
      },
    );

    if (res.modifiedCount === 0) {
      return { job: existing, deduplicated: true };
    }

    return {
      job: {
        ...existing,
        webhookDedupeKeys: [...existing.webhookDedupeKeys, dedupeKey],
      },
      deduplicated: false,
    };
  }

  async markCompleted(interactionId: string, resultText?: string): Promise<void> {
    const db = this.mongo.getDb();
    if (!db) return;
    await db.collection<AsyncJobRecord>('jobs').updateOne(
      { interactionId },
      {
        $set: {
          status: 'completed',
          resultText,
          updatedAt: new Date(),
        },
      },
    );
  }

  async markFailed(interactionId: string, errorMessage: string): Promise<void> {
    const db = this.mongo.getDb();
    if (!db) return;
    await db.collection<AsyncJobRecord>('jobs').updateOne(
      { interactionId },
      {
        $set: {
          status: 'failed',
          errorMessage,
          updatedAt: new Date(),
        },
      },
    );
  }
}
