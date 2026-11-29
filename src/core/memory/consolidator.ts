import { randomUUID } from 'node:crypto';
import { LIMITS } from '../../config/limits.config.js';
import { logger } from '../../shared/logger.js';
import type {
  IEmbeddingPort,
  IMemoryExtractorPort,
  IMemoryRepository,
  MemoryFact,
} from '../ports/memory.port.js';

export class MemoryConsolidator {
  constructor(
    private readonly repo: IMemoryRepository,
    private readonly embeddings: IEmbeddingPort,
    private readonly extractor: IMemoryExtractorPort,
  ) {}

  async consolidateIfNeeded(userId: string): Promise<{ rolledUpClusters: number; archivedFacts: number }> {
    const activeCount = await this.repo.countActiveFacts(userId);
    if (activeCount <= LIMITS.MEMORY_V2.CONSOLIDATION_ACTIVE_THRESHOLD) {
      return { rolledUpClusters: 0, archivedFacts: 0 };
    }

    const activeFacts = await this.repo.findAllActiveFacts(userId);
    let clusters: Awaited<ReturnType<IMemoryExtractorPort['consolidateFacts']>> = [];
    try {
      clusters = await this.extractor.consolidateFacts(activeFacts);
    } catch (err) {
      logger.warn({ err, userId }, 'Memory consolidation LLM call failed');
      return { rolledUpClusters: 0, archivedFacts: 0 };
    }

    if (clusters.length === 0) return { rolledUpClusters: 0, archivedFacts: 0 };

    const now = new Date();
    let rolledUpClusters = 0;
    let archivedFacts = 0;

    const prepared = clusters.map((c) => ({ id: randomUUID(), cluster: c }));
    const vecMap = await this.embeddings
      .embedDocuments(
        prepared.map((p) => ({
          id: p.id,
          text: p.cluster.rolledUpFact.text,
          instruction: `title: ${p.cluster.rolledUpFact.kind} | text: `,
        })),
      )
      .catch(() => new Map<string, Float32Array>());

    for (const { id, cluster } of prepared) {
      if (cluster.sourceFactIds.length < 2) continue;
      const vec = vecMap.get(id);
      const rolledFact: MemoryFact = {
        _id: id,
        userId,
        kind: cluster.rolledUpFact.kind,
        text: cluster.rolledUpFact.text.slice(0, 240),
        scope: cluster.rolledUpFact.scope,
        importance: Math.max(0.3, Math.min(1, cluster.rolledUpFact.importance)),
        confidence: Math.max(0.5, Math.min(1, cluster.rolledUpFact.confidence)),
        status: 'active',
        emb: vec
          ? { model: 'gemini-embedding-2', dim: 768, v: Array.from(vec) }
          : undefined,
        source: {
          origin: 'consolidation',
          recordedAt: now,
        },
        validFrom: now,
        accessCount: 0,
        lastAccessedAt: now,
        createdAt: now,
        updatedAt: now,
      };

      await this.repo.insertFact(rolledFact);
      await this.repo.markArchivedBatch(userId, cluster.sourceFactIds, id, now);
      rolledUpClusters += 1;
      archivedFacts += cluster.sourceFactIds.length;
    }

    return { rolledUpClusters, archivedFacts };
  }
}
