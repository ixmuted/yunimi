import {
  appendMessagesToArchive,
  type ConversationArchiveBucketDoc,
  type ConversationDoc,
} from '../repositories/conversation.repo.js';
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
  {
    id: '003_permanent_chat_history',
    version: 3,
    name: 'Permanent Chat History & Bucketed Archive',
    description:
      'Drops the legacy 30-day TTL index on conversations and backfills existing rolling-window chats into permanent conversation_archive buckets.',
    async up(ctx) {
      let matched = 0;
      let modified = 0;
      let batches = 0;

      if (!ctx.dryRun) {
        try {
          const indexes = await ctx.db.collection('conversations').indexes();
          const ttlIdx = indexes.find(
            (idx) => idx.name === 'updatedAt_1' && typeof idx.expireAfterSeconds === 'number',
          );
          if (ttlIdx?.name) {
            await ctx.db.collection('conversations').dropIndex(ttlIdx.name);
          }
          await ctx.db.collection('conversations').createIndex({ updatedAt: 1 });
        } catch {
          // Ignore if conversations collection does not yet exist
        }
        await ctx.db
          .collection('conversation_archive')
          .createIndex({ conversationKey: 1, bucketSeq: 1 }, { unique: true });
        await ctx.db
          .collection('conversation_archive')
          .createIndex({ scopeType: 1, scopeId: 1, firstTimestamp: 1, bucketSeq: 1 });
      }

      const cursor = ctx.db
        .collection<ConversationDoc>('conversations')
        .find({ 'recentMessages.0': { $exists: true } })
        .batchSize(50);

      try {
        for await (const doc of cursor) {
          const existing = await ctx.db
            .collection<ConversationArchiveBucketDoc>('conversation_archive')
            .findOne({ conversationKey: doc._id }, { projection: { _id: 1 } });
          if (existing) continue;

          matched += 1;
          if (!ctx.dryRun && doc.recentMessages.length > 0) {
            await appendMessagesToArchive(ctx.db, doc._id, doc.recentMessages);
            modified += 1;
          }
          batches += 1;
        }
      } finally {
        await cursor.close().catch(() => undefined);
      }

      return { matched, modified, batches };
    },
    async down() {
      // Intentionally non-destructive: never delete archived chat history on rollback.
      return { matched: 0, modified: 0, batches: 0 };
    },
  },
];
