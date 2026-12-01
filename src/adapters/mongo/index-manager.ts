import type { Db } from 'mongodb';
import { logger } from '../../shared/logger.js';
import {
  MEMORY_VECTOR_INDEX_DEFINITION,
  MEMORY_VECTOR_INDEX_NAME,
} from './repositories/memory.repo.js';

/**
 * Idempotently ensures all MongoDB collections, TTL indexes, capped audit collection,
 * knowledge_chunks indexes, and the Atlas Vector Search index at startup.
 */
export async function ensureMongoIndexes(db: Db): Promise<void> {
  // 1. Core operational collections (conversations & conversation_archive have NO TTL — saved permanently until cleared)
  try {
    const convIndexes = await db.collection('conversations').indexes();
    const ttlIdx = convIndexes.find(
      (idx) => idx.name === 'updatedAt_1' && typeof idx.expireAfterSeconds === 'number',
    );
    if (ttlIdx?.name) {
      await db.collection('conversations').dropIndex(ttlIdx.name);
      logger.info('Dropped legacy 30-day TTL index on conversations');
    }
  } catch {
    // Collection may not exist yet on a fresh database
  }
  await db.collection('conversations').createIndex({ updatedAt: 1 });

  await db
    .collection('conversation_archive')
    .createIndex({ conversationKey: 1, bucketSeq: 1 }, { unique: true });
  await db
    .collection('conversation_archive')
    .createIndex({ scopeType: 1, scopeId: 1, firstTimestamp: 1, bucketSeq: 1 });

  await db
    .collection('usage_daily')
    .createIndex({ date: 1, scopeType: 1, scopeId: 1 }, { unique: true });
  await db
    .collection('usage_daily')
    .createIndex({ createdAt: 1 }, { expireAfterSeconds: 90 * 24 * 60 * 60 });

  await db
    .collection('idempotency')
    .createIndex({ createdAt: 1 }, { expireAfterSeconds: 5 * 60 });

  await db.collection('jobs').createIndex({ interactionId: 1 }, { unique: true });
  await db
    .collection('jobs')
    .createIndex({ createdAt: 1 }, { expireAfterSeconds: 7 * 24 * 60 * 60 });

  // 2. Persistent reminders, birthdays & free MongoDB knowledge search chunks
  await db.collection('scheduled_reminders').createIndex({ status: 1, fireAt: 1 });
  await db.collection('scheduled_reminders').createIndex({ userId: 1, status: 1 });
  await db
    .collection('users')
    .createIndex({ 'birthday.month': 1, 'birthday.day': 1 }, { sparse: true });
  await db.collection('knowledge_chunks').createIndex({ storeName: 1, updatedAt: -1 });

  // 3. Memory v2 collections (NO TTL on memory_facts, memory_profiles, guild_memory, guild_member_profiles, guild_social_edges)
  await db
    .collection('memory_facts')
    .createIndex({ userId: 1, status: 1, importance: -1, lastAccessedAt: -1 });
  await db
    .collection('memory_facts')
    .createIndex({ userId: 1, 'scope.kind': 1, 'scope.guildId': 1, status: 1 });
  await db.collection('guild_member_profiles').createIndex({ guildId: 1, updatedAt: -1 });
  await db.collection('guild_social_edges').createIndex({ guildId: 1, updatedAt: -1 });

  // Short-lived episodic summaries (10-day TTL via expiresAt)
  await db.collection('memory_episodes').createIndex({ conversationKey: 1, createdAt: -1 });
  await db.collection('memory_episodes').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });

  // 48h TTL strictly on memory_queue
  await db
    .collection('memory_queue')
    .createIndex({ createdAt: 1 }, { expireAfterSeconds: 48 * 60 * 60 });

  // 5 MB capped collection for memory_audit
  const existingAudit = await db.listCollections({ name: 'memory_audit' }).toArray();
  if (existingAudit.length === 0) {
    await db.createCollection('memory_audit', { capped: true, size: 5 * 1024 * 1024 });
  }

  // 4. MongoDB Atlas Vector Search index (768-d, cosine, scalar int8 quantization)
  try {
    const col = db.collection('memory_facts');
    const existing = await col.listSearchIndexes(MEMORY_VECTOR_INDEX_NAME).toArray();
    if (existing.length === 0) {
      await col.createSearchIndex({
        name: MEMORY_VECTOR_INDEX_NAME,
        type: 'vectorSearch',
        definition: MEMORY_VECTOR_INDEX_DEFINITION,
      });
      logger.info({ index: MEMORY_VECTOR_INDEX_NAME }, 'Created Atlas Vector Search index');
    } else {
      logger.debug({ index: MEMORY_VECTOR_INDEX_NAME }, 'Atlas Vector Search index already exists');
    }
  } catch (err) {
    logger.warn(
      { err },
      'Could not create Atlas Vector Search index programmatically; create memory_facts_vector_idx in Atlas UI if on M0',
    );
  }

  logger.info('All MongoDB indexes, TTLs, capped audit collection, and vector index ensured');
}
