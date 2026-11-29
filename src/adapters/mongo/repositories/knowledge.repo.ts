import type { Collection } from 'mongodb';
import type { FileSearchChunk, IFileSearchPort } from '../../../core/ports/files.port.js';
import type { IEmbeddingPort } from '../../../core/ports/memory.port.js';
import { logger } from '../../../shared/logger.js';
import type { MongoConnection } from '../mongo.connection.js';

export interface KnowledgeChunkDoc {
  _id: string;
  storeName: string;
  text: string;
  sourceTitle?: string;
  sourceUri?: string;
  embedding?: number[];
  updatedAt: Date;
}

function escapeRegex(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function tokenizeQuery(query: string): string[] {
  return Array.from(
    new Set(
      query
        .toLowerCase()
        .split(/[^a-z0-9_]+/i)
        .filter((t) => t.length >= 3),
    ),
  ).slice(0, 8);
}

/**
 * Free MongoDB-backed document/knowledge search alternative to paid Gemini File Search.
 * Uses MongoDB Atlas `$vectorSearch` when embeddings + vector index are available,
 * and falls back cleanly to token-scored MongoDB regex search with zero external billing.
 */
export class MongoKnowledgeSearchAdapter implements IFileSearchPort {
  constructor(
    private readonly mongo: MongoConnection,
    private readonly embeddings?: IEmbeddingPort,
    private readonly vectorIndexName = 'knowledge_vector_index',
  ) {}

  private collection(): Collection<KnowledgeChunkDoc> | null {
    const db = this.mongo.getDb();
    return db ? db.collection<KnowledgeChunkDoc>('knowledge_chunks') : null;
  }

  async upsertChunk(doc: KnowledgeChunkDoc): Promise<void> {
    const col = this.collection();
    if (!col) return;
    await col.updateOne(
      { _id: doc._id },
      { $set: { ...doc, updatedAt: doc.updatedAt ?? new Date() } },
      { upsert: true },
    );
  }

  async search(query: string, storeName: string, topK = 3): Promise<FileSearchChunk[]> {
    const trimmed = query.trim();
    const col = this.collection();
    if (!col || !trimmed) return [];

    // 1. Try MongoDB Atlas $vectorSearch if an embedding adapter is configured
    if (this.embeddings) {
      try {
        const queryVec = await this.embeddings.embedQuery(trimmed);
        if (queryVec && queryVec.length > 0) {
          const rows = await col
            .aggregate<KnowledgeChunkDoc & { score?: number }>([
              {
                $vectorSearch: {
                  index: this.vectorIndexName,
                  path: 'embedding',
                  queryVector: Array.from(queryVec),
                  numCandidates: Math.max(topK * 10, 30),
                  limit: topK,
                  filter: storeName ? { storeName } : undefined,
                },
              },
              {
                $project: {
                  text: 1,
                  sourceTitle: 1,
                  sourceUri: 1,
                  score: { $meta: 'vectorSearchScore' },
                },
              },
            ])
            .toArray();

          if (rows.length > 0) {
            return rows.map((r) => ({
              text: r.text,
              sourceTitle: r.sourceTitle,
              sourceUri: r.sourceUri,
              score: typeof r.score === 'number' ? r.score : undefined,
            }));
          }
        }
      } catch (err) {
        logger.debug(
          { err, storeName },
          'MongoDB $vectorSearch unavailable on knowledge_chunks; falling back to lexical search',
        );
      }
    }

    // 2. Free lexical fallback over MongoDB (works on any MongoDB tier, no Atlas Vector index required)
    try {
      const tokens = tokenizeQuery(trimmed);
      if (tokens.length === 0) return [];

      const regex = new RegExp(tokens.map(escapeRegex).join('|'), 'i');
      const filter: Record<string, unknown> = { text: regex };
      if (storeName) filter['storeName'] = storeName;

      const candidates = await col
        .find(filter, { projection: { text: 1, sourceTitle: 1, sourceUri: 1 } })
        .limit(Math.max(topK * 5, 15))
        .toArray();

      const scored = candidates
        .map((doc) => {
          const lower = doc.text.toLowerCase();
          let hits = 0;
          for (const tok of tokens) {
            if (lower.includes(tok)) hits += 1;
          }
          return { doc, score: hits / tokens.length };
        })
        .filter((entry) => entry.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, topK);

      return scored.map(({ doc, score }) => ({
        text: doc.text,
        sourceTitle: doc.sourceTitle,
        sourceUri: doc.sourceUri,
        score: Number(score.toFixed(3)),
      }));
    } catch (err) {
      logger.warn({ err, storeName }, 'MongoDB lexical knowledge search failed');
      return [];
    }
  }
}
