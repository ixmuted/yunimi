import { gunzipSync } from 'node:zlib';
import type { Db } from 'mongodb';
import { describe, expect, it } from 'vitest';
import {
  appendMessagesToArchive,
  parseConversationKey,
  type ConversationArchiveBucketDoc,
} from '../../src/adapters/mongo/repositories/conversation.repo.js';
import type { ArchivedConversationMessage } from '../../src/core/ports/storage.port.js';
import { buildStreamingHistoryExport } from '../../src/transport/discord/components/settings/settings.helpers.js';

function createInMemoryArchiveDb(): {
  db: Db;
  buckets: ConversationArchiveBucketDoc[];
} {
  const buckets: ConversationArchiveBucketDoc[] = [];

  const col = {
    find(filter: Partial<ConversationArchiveBucketDoc> = {}) {
      let items = buckets.filter((b) =>
        Object.entries(filter).every(([k, v]) => (b as unknown as Record<string, unknown>)[k] === v),
      );
      const cursor = {
        sort(spec: Record<string, 1 | -1>) {
          const [field, dir] = Object.entries(spec)[0]!;
          items = [...items].sort((a, b) => {
            const av = Number((a as unknown as Record<string, unknown>)[field] ?? 0);
            const bv = Number((b as unknown as Record<string, unknown>)[field] ?? 0);
            return dir === 1 ? av - bv : bv - av;
          });
          return cursor;
        },
        limit(n: number) {
          items = items.slice(0, n);
          return cursor;
        },
        async next() {
          return items[0] ?? null;
        },
      };
      return cursor;
    },
    async updateOne(
      filter: Record<string, unknown>,
      update: {
        $push?: { messages?: { $each: ConversationArchiveBucketDoc['messages'] } };
        $inc?: { count?: number };
        $max?: { lastTimestamp?: Date };
        $set?: { updatedAt?: Date };
      },
    ) {
      const target = buckets.find((b) => {
        if (b.conversationKey !== filter.conversationKey) return false;
        if (b.bucketSeq !== filter.bucketSeq) return false;
        const countCond = filter.count as { $lte?: number } | undefined;
        if (countCond?.$lte !== undefined && b.count > countCond.$lte) return false;
        return true;
      });
      if (!target) return { modifiedCount: 0 };
      if (update.$push?.messages?.$each) {
        target.messages.push(...update.$push.messages.$each);
      }
      if (update.$inc?.count) {
        target.count += update.$inc.count;
      }
      if (update.$max?.lastTimestamp && update.$max.lastTimestamp > target.lastTimestamp) {
        target.lastTimestamp = update.$max.lastTimestamp;
      }
      if (update.$set?.updatedAt) {
        target.updatedAt = update.$set.updatedAt;
      }
      return { modifiedCount: 1 };
    },
    async insertOne(doc: ConversationArchiveBucketDoc) {
      buckets.push({ ...doc, messages: [...doc.messages] });
      return { insertedId: `${doc.conversationKey}:${doc.bucketSeq}` };
    },
  };

  const db = {
    collection: () => col,
  } as unknown as Db;

  return { db, buckets };
}

describe('Permanent Bucketed Chat Archive & Streaming Export', () => {
  it('parses all conversation key scopes accurately', () => {
    expect(parseConversationKey('dm:111')).toEqual({ scopeType: 'user', scopeId: '111' });
    expect(parseConversationKey('user:222')).toEqual({ scopeType: 'user', scopeId: '222' });
    expect(parseConversationKey('guild:999:shared')).toEqual({
      scopeType: 'guild',
      scopeId: '999',
    });
    expect(parseConversationKey('guild:999:channel:555')).toEqual({
      scopeType: 'guild',
      scopeId: '999',
      channelId: '555',
    });
  });

  it('rolls messages cleanly across fixed-size buckets without unbounded document growth', async () => {
    const { db, buckets } = createInMemoryArchiveDb();
    const base = Date.UTC(2026, 10, 1, 12, 0, 0);
    const msgs = Array.from({ length: 8 }, (_, i) => ({
      role: i % 2 === 0 ? ('user' as const) : ('model' as const),
      content: `message #${i + 1}`,
      authorName: i % 2 === 0 ? 'Ankit' : undefined,
      timestamp: new Date(base + i * 1000),
    }));

    await appendMessagesToArchive(db, 'guild:g1:channel:c1', msgs.slice(0, 2), 3);
    await appendMessagesToArchive(db, 'guild:g1:channel:c1', msgs.slice(2, 5), 3);
    await appendMessagesToArchive(db, 'guild:g1:channel:c1', msgs.slice(5, 8), 3);

    expect(buckets).toHaveLength(3);
    expect(buckets.map((b) => [b.bucketSeq, b.count])).toEqual([
      [0, 3],
      [1, 3],
      [2, 2],
    ]);
    expect(buckets[0]!.scopeType).toBe('guild');
    expect(buckets[0]!.scopeId).toBe('g1');
    expect(buckets[0]!.channelId).toBe('c1');
  });

  it('exports entire multi-channel server chat as plain .txt when under Discord limit', async () => {
    async function* fakeStream(): AsyncIterable<ArchivedConversationMessage> {
      yield {
        role: 'user',
        content: 'hello from general',
        authorName: 'Alice',
        timestamp: new Date('2026-11-30T10:00:00.000Z'),
        conversationKey: 'guild:g1:channel:c1',
        channelId: 'c1',
      };
      yield {
        role: 'model',
        content: 'shut up alice',
        timestamp: new Date('2026-11-30T10:00:02.000Z'),
        conversationKey: 'guild:g1:channel:c1',
        channelId: 'c1',
      };
      yield {
        role: 'user',
        content: 'hey from bot-spam',
        authorName: 'Bob',
        timestamp: new Date('2026-11-30T10:05:00.000Z'),
        conversationKey: 'guild:g1:channel:c2',
        channelId: 'c2',
      };
    }

    const res = await buildStreamingHistoryExport(fakeStream(), {
      title: 'Entire Server — Test Guild',
      baseFileName: 'yunimi-test-history',
      resolveChannelLabel: (m) => (m.channelId === 'c1' ? '#general' : '#bot-spam'),
    });

    expect(res.compressed).toBe(false);
    expect(res.truncated).toBe(false);
    expect(res.messageCount).toBe(3);
    expect(res.files).toHaveLength(1);
    expect(res.files[0]!.name).toBe('yunimi-test-history.txt');
    const text = res.files[0]!.buffer.toString('utf8');
    expect(text).toContain('[#general] Alice:\nhello from general');
    expect(text).toContain('[#general] Yunimi:\nshut up alice');
    expect(text).toContain('[#bot-spam] Bob:\nhey from bot-spam');
  });

  it('automatically gzip-compresses large exports and respects safety memory caps', async () => {
    async function* hugeStream(): AsyncIterable<ArchivedConversationMessage> {
      for (let i = 0; i < 400; i++) {
        yield {
          role: i % 2 === 0 ? 'user' : 'model',
          content: `Line ${i}: ${'repeated-chat-content-'.repeat(8)}`,
          authorName: 'Ankit',
          timestamp: new Date(Date.UTC(2026, 10, 1) + i * 1000),
          conversationKey: 'dm:u1',
        };
      }
    }

    const res = await buildStreamingHistoryExport(hugeStream(), {
      title: 'User Ankit',
      baseFileName: 'yunimi-history',
      maxPartBytes: 8 * 1024,
      maxRawBytes: 512 * 1024,
    });

    expect(res.compressed).toBe(true);
    expect(res.truncated).toBe(false);
    expect(res.messageCount).toBe(400);
    expect(res.files).toHaveLength(1);
    expect(res.files[0]!.name).toBe('yunimi-history.txt.gz');
    expect(res.files[0]!.buffer.byteLength).toBeLessThanOrEqual(8 * 1024);

    const unzipped = gunzipSync(res.files[0]!.buffer).toString('utf8');
    expect(unzipped).toContain('Line 0:');
    expect(unzipped).toContain('Line 399:');
  });
});
