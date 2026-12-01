import type { Db, Document, Filter, UpdateFilter } from 'mongodb';

export interface MigrationStepStats {
  matched?: number;
  modified?: number;
  batches?: number;
}

export interface BatchUpdateOptions {
  /** Number of documents per cursor batch / bulkWrite chunk (default 100). */
  batchSize?: number;
  /** Delay between batches in ms to avoid Atlas M0 IOPS spikes (default 50). */
  batchDelayMs?: number;
}

export interface MigrationContext {
  readonly db: Db;
  readonly dryRun: boolean;
  /**
   * Streams matching documents using a MongoDB cursor (constant O(batchSize) RAM)
   * and applies atomic field-level updates via bulkWrite without read-modify-write races.
   */
  batchUpdate<T extends Document = Document>(
    collectionName: string,
    filter: Filter<T>,
    update: UpdateFilter<T>,
    options?: BatchUpdateOptions,
  ): Promise<Required<MigrationStepStats>>;
}

export interface MigrationDefinition {
  /** Unique immutable identifier (e.g. "001_backfill_schema_v2_defaults"). */
  readonly id: string;
  /** Strictly ascending integer version. */
  readonly version: number;
  /** Human-readable name. */
  readonly name: string;
  /** Short description of the change (used in checksum & audit trail). */
  readonly description: string;
  /** Optional explicit checksum seed; defaults to hash of id + version + up.toString(). */
  readonly checksumSeed?: string;
  /** Idempotent forward migration. */
  up(ctx: MigrationContext): Promise<MigrationStepStats | undefined>;
  /** Optional rollback migration. */
  down?(ctx: MigrationContext): Promise<MigrationStepStats | undefined>;
}

export type MigrationStatus = 'applied' | 'failed' | 'rolled_back';

export interface MigrationRecord {
  _id: string;
  version: number;
  name: string;
  description: string;
  checksum: string;
  status: MigrationStatus;
  appliedAt: Date;
  durationMs: number;
  instanceId: string;
  stats?: MigrationStepStats;
  error?: string;
}

export interface MigrationLockDoc {
  _id: string;
  ownerId: string;
  acquiredAt: Date;
  expiresAt: Date;
}

export interface MigrationRunSummary {
  applied: string[];
  skipped: string[];
  dryRun: boolean;
  totalDurationMs: number;
}

export interface MigrationStatusReport {
  applied: MigrationRecord[];
  pending: Array<Pick<MigrationDefinition, 'id' | 'version' | 'name' | 'description'>>;
  failed: MigrationRecord[];
}
