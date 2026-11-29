import { MongoClient } from 'mongodb';
import { ensureMongoIndexes } from '../src/adapters/mongo/index-manager.js';
import { loadEnv } from '../src/config/env.schema.js';
import { logger } from '../src/shared/logger.js';

async function main(): Promise<void> {
  const env = loadEnv();
  const client = new MongoClient(env.MONGO_URI, { serverSelectionTimeoutMS: 5_000 });
  await client.connect();

  try {
    await ensureMongoIndexes(client.db(env.MONGO_DB_NAME));
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  logger.fatal({ err }, 'Failed to setup MongoDB indexes');
  process.exit(1);
});
