import { MongoClient, type Db } from 'mongodb';
import { logger } from '../../shared/logger.js';

export class MongoConnection {
  private client: MongoClient | null = null;
  private db: Db | null = null;
  private healthy = false;

  constructor(
    private readonly uri: string,
    private readonly dbName: string,
  ) {}

  async connect(): Promise<void> {
    try {
      this.client = new MongoClient(this.uri, {
        maxPoolSize: 20,
        minPoolSize: 2,
        maxIdleTimeMS: 30_000,
        serverSelectionTimeoutMS: 3_000,
        socketTimeoutMS: 10_000,
        connectTimeoutMS: 5_000,
      });

      this.client.on('serverHeartbeatFailed', () => {
        this.healthy = false;
      });
      this.client.on('serverHeartbeatSucceeded', () => {
        this.healthy = true;
      });

      await this.client.connect();
      this.db = this.client.db(this.dbName);
      await this.db.command({ ping: 1 });
      this.healthy = true;
      logger.info({ dbName: this.dbName }, 'Connected to MongoDB');
    } catch (err) {
      this.healthy = false;
      logger.error({ err }, 'MongoDB connection failed; operating in degraded DB-down mode');
    }
  }

  getDb(): Db | null {
    return this.healthy ? this.db : null;
  }

  isHealthy(): boolean {
    return this.healthy && this.db !== null;
  }

  async ping(): Promise<boolean> {
    if (!this.db) return false;
    try {
      await this.db.command({ ping: 1 });
      this.healthy = true;
      return true;
    } catch {
      this.healthy = false;
      return false;
    }
  }

  async disconnect(): Promise<void> {
    this.healthy = false;
    if (this.client) {
      await this.client.close().catch(() => undefined);
      this.client = null;
      this.db = null;
      logger.info('Disconnected from MongoDB');
    }
  }
}
