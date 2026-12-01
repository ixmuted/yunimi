import type { MigrationDefinition } from './migration.types.js';

/**
 * Ordered, immutable list of versioned MongoDB migrations for Yunimi.
 *
 * Rules (Expand-Contract / Zero-Downtime):
 * - NEVER modify an already-applied migration (checksum verification will fail fast).
 * - Always use atomic field-level filters (`$exists: false`) so live user writes are never clobbered.
 * - Always use `ctx.batchUpdate(...)` for O(batchSize) RAM and Atlas M0-friendly IOPS.
 */
export const YUNIMI_MIGRATIONS: readonly MigrationDefinition[] = [
  {
    id: '001_backfill_schema_v2_defaults',
    version: 1,
    name: 'Backfill Schema v2 Defaults',
    description:
      'Idempotently backfills missing v2 memory and settings defaults on users and guilds without overwriting existing preferences.',
    async up(ctx) {
      const u1 = await ctx.batchUpdate(
        'users',
        { memoryEnabled: { $exists: false } },
        {
          $set: {
            schemaVersion: 2,
            memoryEnabled: false,
            memoryIncludeSensitive: false,
            memoryShowFooter: true,
            crossContextEnabled: false,
            memoryVersion: 0,
          },
        },
      );

      const g1 = await ctx.batchUpdate(
        'guilds',
        { serverMemoryEnabled: { $exists: false } },
        {
          $set: {
            schemaVersion: 2,
            memoryAllowed: true,
            serverMemoryEnabled: false,
            serverChatHistory: false,
          },
        },
      );

      return {
        matched: u1.matched + g1.matched,
        modified: u1.modified + g1.modified,
        batches: u1.batches + g1.batches,
      };
    },
  },
  {
    id: '002_backfill_fast_mode_default',
    version: 2,
    name: 'Backfill Fast Mode Default (ON)',
    description:
      'Sets fastMode=true on existing users and guilds that do not yet have fastMode explicitly configured.',
    async up(ctx) {
      const u = await ctx.batchUpdate(
        'users',
        { fastMode: { $exists: false } },
        { $set: { fastMode: true } },
      );

      const g = await ctx.batchUpdate(
        'guilds',
        { fastMode: { $exists: false } },
        { $set: { fastMode: true } },
      );

      return {
        matched: u.matched + g.matched,
        modified: u.modified + g.modified,
        batches: u.batches + g.batches,
      };
    },
    async down(ctx) {
      const u = await ctx.batchUpdate(
        'users',
        { fastMode: { $exists: true } },
        { $unset: { fastMode: '' } },
      );
      const g = await ctx.batchUpdate(
        'guilds',
        { fastMode: { $exists: true } },
        { $unset: { fastMode: '' } },
      );
      return {
        matched: u.matched + g.matched,
        modified: u.modified + g.modified,
        batches: u.batches + g.batches,
      };
    },
  },
];
