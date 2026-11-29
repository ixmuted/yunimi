import { MongoClient } from 'mongodb';
import { loadEnv } from '../src/config/env.schema.js';
import { logger } from '../src/shared/logger.js';

async function main(): Promise<void> {
  const env = loadEnv();
  const client = new MongoClient(env.MONGO_URI, { serverSelectionTimeoutMS: 5_000 });
  await client.connect();

  try {
    const db = client.db(env.MONGO_DB_NAME);

    // 1. conversations: 30-day inactivity TTL
    await db
      .collection('conversations')
      .createIndex({ updatedAt: 1 }, { expireAfterSeconds: 30 * 24 * 60 * 60 });

    // 2. usage_daily: unique (date, scopeType, scopeId) + 90-day TTL
    await db
      .collection('usage_daily')
      .createIndex({ date: 1, scopeType: 1, scopeId: 1 }, { unique: true });
    await db
      .collection('usage_daily')
      .createIndex({ createdAt: 1 }, { expireAfterSeconds: 90 * 24 * 60 * 60 });

    // 3. idempotency: 5-minute TTL
    await db
      .collection('idempotency')
      .createIndex({ createdAt: 1 }, { expireAfterSeconds: 5 * 60 });

    // 4. jobs: unique interactionId + 7-day TTL
    await db.collection('jobs').createIndex({ interactionId: 1 }, { unique: true });
    await db
      .collection('jobs')
      .createIndex({ createdAt: 1 }, { expireAfterSeconds: 7 * 24 * 60 * 60 });

    logger.info('All MongoDB indexes and TTLs ensured idempotently');
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  logger.fatal({ err }, 'Failed to setup MongoDB indexes');
  process.exit(1);
});
