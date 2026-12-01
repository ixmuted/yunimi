import { YUNIMI_MIGRATIONS } from '../src/adapters/mongo/migrations/index.js';
import { MongoMigrationRunner } from '../src/adapters/mongo/migrations/migration.runner.js';
import { MongoConnection } from '../src/adapters/mongo/mongo.connection.js';
import { loadEnv } from '../src/config/env.schema.js';
import { logger } from '../src/shared/logger.js';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0] ?? 'up';
  const dryRun = args.includes('--dry-run');

  const env = loadEnv();
  const mongo = new MongoConnection(env.MONGO_URI, env.MONGO_DB_NAME);
  await mongo.connect();

  try {
    const db = mongo.getDb();
    if (!db) {
      throw new Error('Failed to obtain MongoDB database handle');
    }

    const runner = new MongoMigrationRunner(db, YUNIMI_MIGRATIONS);

    if (command === 'status') {
      const report = await runner.status();
      logger.info(
        {
          applied: report.applied.map((r) => ({ id: r._id, version: r.version, appliedAt: r.appliedAt })),
          pending: report.pending,
          failed: report.failed.map((r) => ({ id: r._id, error: r.error })),
        },
        'Migration status report',
      );
      return;
    }

    if (command === 'down') {
      const stepsArg = Number(args[1] ?? '1');
      const steps = Number.isFinite(stepsArg) && stepsArg > 0 ? Math.floor(stepsArg) : 1;
      const rolledBack = await runner.down(steps, { dryRun });
      logger.info({ rolledBack, dryRun }, 'Migration rollback completed');
      return;
    }

    const summary = await runner.up({ dryRun });
    logger.info(summary, 'Migration up completed');
  } finally {
    await mongo.disconnect();
  }
}

main().catch((err) => {
  logger.error({ err }, 'Migration CLI failed');
  process.exit(1);
});
