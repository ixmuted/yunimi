import { describe, expect, it, vi } from 'vitest';
import type { MongoConnection } from '../../src/adapters/mongo/mongo.connection.js';
import { MongoConversationRepository } from '../../src/adapters/mongo/repositories/conversation.repo.js';
import { MongoEpisodicRepository } from '../../src/adapters/mongo/repositories/episodic.repo.js';
import { MongoGuildRepository } from '../../src/adapters/mongo/repositories/guild.repo.js';
import { MongoIdempotencyRepository } from '../../src/adapters/mongo/repositories/idempotency.repo.js';
import { MongoKnowledgeSearchAdapter } from '../../src/adapters/mongo/repositories/knowledge.repo.js';
import { MongoMemoryRepository } from '../../src/adapters/mongo/repositories/memory.repo.js';
import { MongoQuotaRepository } from '../../src/adapters/mongo/repositories/quota.repo.js';
import { MongoUserRepository } from '../../src/adapters/mongo/repositories/user.repo.js';

function createMockMongo(collections: Record<string, Record<string, unknown>>): MongoConnection {
  return {
    getDb: () => ({
      collection: (name: string) => {
        if (!collections[name]) collections[name] = {};
        return collections[name];
      },
    }),
  } as unknown as MongoConnection;
}

describe('MongoDB repositories', () => {
  it('MongoConversationRepository uses atomic $push + $slice on append and reads recent messages', async () => {
    const updateOne = vi.fn(async () => ({}));
    const findOne = vi.fn(async () => ({
      _id: 'guild:g1:shared',
      recentMessages: [
        { role: 'user', content: 'hi', timestamp: new Date().toISOString() },
        { role: 'model', content: 'hey', timestamp: new Date().toISOString() },
      ],
    }));
    const deleteMany = vi.fn(async () => ({ deletedCount: 2 }));

    const archiveDeleteMany = vi.fn(async () => ({ deletedCount: 0 }));
    const archiveInsertOne = vi.fn(async () => ({}));
    const archiveFind = vi.fn(() => ({
      sort: () => ({ limit: () => ({ next: async () => null }) }),
    }));
    const repo = new MongoConversationRepository(
      createMockMongo({
        conversations: { updateOne, findOne, deleteMany },
        conversation_archive: {
          find: archiveFind,
          insertOne: archiveInsertOne,
          updateOne: vi.fn(async () => ({ modifiedCount: 1 })),
          deleteMany: archiveDeleteMany,
        },
      }),
    );
    await repo.append('guild:g1:shared', [{ role: 'user', content: 'hi', timestamp: new Date() }], 10);
    expect(updateOne).toHaveBeenCalledTimes(1);
    const updateArg = (updateOne.mock.calls[0] as unknown[])[1] as Record<string, unknown>;
    expect(updateArg['$push']).toBeDefined();

    const recent = await repo.getRecent('guild:g1:shared', 10);
    expect(recent).toHaveLength(2);
    expect(recent[0]!.timestamp).toBeInstanceOf(Date);
    expect(await repo.clearByPrefix('guild:g1:')).toBe(2);
  });

  it('MongoMemoryRepository uses $cond embQ projection on findActiveHotFacts and batches audits', async () => {
    const capturedPipelines: unknown[][] = [];
    const insertMany = vi.fn(async () => ({}));
    const aggregate = vi.fn((pipeline: unknown[]) => {
      capturedPipelines.push(pipeline);
      return { toArray: async () => [] };
    });

    const repo = new MongoMemoryRepository(
      createMockMongo({
        memory_facts: { aggregate },
        memory_audit: { insertMany },
      }),
    );

    await repo.findActiveHotFacts('u1', 100);
    expect(aggregate).toHaveBeenCalledTimes(1);
    const projectStage = capturedPipelines[0]!.find(
      (s) => typeof s === 'object' && s !== null && '$project' in s,
    ) as { $project: Record<string, unknown> };
    expect(projectStage.$project['embQ']).toBe(1);
    expect(projectStage.$project['emb.v']).toBeDefined();

    repo.startAuditFlusher(60_000);
    await repo.appendAudit({
      _id: 'a1',
      userId: 'u1',
      actor: 'user',
      action: 'fact_add',
      targetId: 'f1',
      summary: 'added',
      ts: new Date(),
    });
    expect(insertMany).not.toHaveBeenCalled();
    await repo.stopAuditFlusher();
    expect(insertMany).toHaveBeenCalledTimes(1);
  });

  it('MongoIdempotencyRepository deduplicates via hot LRU and handles duplicate-key 11000', async () => {
    const insertOne = vi
      .fn()
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce({ code: 11000 });
    const repo = new MongoIdempotencyRepository(
      createMockMongo({ idempotency: { insertOne } }),
    );

    expect(await repo.tryAcquire('m1')).toBe(true);
    expect(await repo.tryAcquire('m1')).toBe(false); // caught by hot LRU
    expect(insertOne).toHaveBeenCalledTimes(1);

    repo.clearCache();
    expect(await repo.tryAcquire('m1')).toBe(false); // caught by Mongo 11000
  });

  it('MongoUserRepository, MongoGuildRepository, MongoQuotaRepository, MongoEpisodicRepository, and MongoKnowledgeSearchAdapter handle null/empty DB gracefully', async () => {
    const disconnected = { getDb: () => null } as unknown as MongoConnection;

    const userRepo = new MongoUserRepository(disconnected);
    const guildRepo = new MongoGuildRepository(disconnected);
    const quotaRepo = new MongoQuotaRepository(disconnected);
    const episodicRepo = new MongoEpisodicRepository(disconnected);
    const knowledgeRepo = new MongoKnowledgeSearchAdapter(disconnected);

    expect(await userRepo.getById('u1')).toBeNull();
    expect(await guildRepo.getById('g1')).toBeNull();
    expect(await quotaRepo.getDailyUsage('2026-11-30', 'user', 'u1')).toBeNull();
    expect(await episodicRepo.findRecentByConversation('dm:u1', 2)).toEqual([]);
    expect(await knowledgeRepo.search('test query', 'default', 3)).toEqual([]);
  });
});
