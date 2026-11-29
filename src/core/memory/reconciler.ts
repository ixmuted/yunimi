import { randomUUID } from 'node:crypto';
import { LIMITS } from '../../config/limits.config.js';
import { logger } from '../../shared/logger.js';
import type {
  ExtractedFactCandidate,
  GrayZonePair,
  IEmbeddingPort,
  IMemoryExtractorPort,
  IMemoryRepository,
  MemoryFact,
  MemoryFactSource,
} from '../ports/memory.port.js';
import { cosineFloat32 } from './ranker.js';
import { checkNeverStore } from './scope.policy.js';

export interface ReconcileSummary {
  added: number;
  updated: number;
  superseded: number;
  nooped: number;
  blocked: number;
}

export class MemoryReconciler {
  constructor(
    private readonly repo: IMemoryRepository,
    private readonly embeddings: IEmbeddingPort,
    private readonly extractor: IMemoryExtractorPort,
  ) {}

  async reconcile(
    userId: string,
    candidates: readonly ExtractedFactCandidate[],
    source: Omit<MemoryFactSource, 'recordedAt'>,
  ): Promise<ReconcileSummary> {
    const summary: ReconcileSummary = {
      added: 0,
      updated: 0,
      superseded: 0,
      nooped: 0,
      blocked: 0,
    };

    if (candidates.length === 0) return summary;

    const validCandidates: Array<{ id: string; candidate: ExtractedFactCandidate }> = [];
    for (const c of candidates) {
      const check = checkNeverStore(c.text);
      if (check.blocked) {
        summary.blocked += 1;
        continue;
      }
      validCandidates.push({ id: randomUUID(), candidate: c });
    }

    if (validCandidates.length === 0) return summary;

    const [existingFacts, vecMap] = await Promise.all([
      this.repo.findAllActiveFacts(userId),
      this.embeddings
        .embedDocuments(
          validCandidates.map((v) => ({
            id: v.id,
            text: v.candidate.text,
            instruction: `title: ${v.candidate.kind} | text: `,
          })),
        )
        .catch(() => new Map<string, Float32Array>()),
    ]);

    const now = new Date();
    const grayZone: GrayZonePair[] = [];
    const grayCandidateMap = new Map<string, { candidate: ExtractedFactCandidate; vec?: Float32Array }>();

    for (const item of validCandidates) {
      const vec = vecMap.get(item.id);
      let bestSim = 0;
      let nearest: MemoryFact | null = null;

      if (vec) {
        for (const ex of existingFacts) {
          if (!ex.emb?.v.length) continue;
          const sim = cosineFloat32(vec, ex.emb.v);
          if (sim > bestSim) {
            bestSim = sim;
            nearest = ex;
          }
        }
      } else {
        const lower = item.candidate.text.trim().toLowerCase();
        const dup = existingFacts.find((e) => e.text.trim().toLowerCase() === lower);
        if (dup) {
          bestSim = 1;
          nearest = dup;
        }
      }

      if (bestSim > LIMITS.MEMORY_V2.RECONCILE_NOOP_SIMILARITY) {
        summary.nooped += 1;
        continue;
      }

      if (bestSim < LIMITS.MEMORY_V2.RECONCILE_ADD_SIMILARITY || !nearest) {
        await this.insertNewFact(userId, item.id, item.candidate, vec, source, now);
        summary.added += 1;
        continue;
      }

      grayZone.push({
        candidateId: item.id,
        candidate: item.candidate,
        nearestExisting: {
          _id: nearest._id,
          text: nearest.text,
          kind: nearest.kind,
          scope: nearest.scope,
          validFrom: nearest.validFrom,
        },
        similarity: bestSim,
      });
      grayCandidateMap.set(item.id, { candidate: item.candidate, vec });
    }

    if (grayZone.length > 0) {
      let decisions: Awaited<ReturnType<IMemoryExtractorPort['reconcileGrayZone']>> = [];
      try {
        decisions = await this.extractor.reconcileGrayZone(grayZone);
      } catch (err) {
        logger.warn({ err }, 'Gray-zone reconciliation LLM failed; defaulting to ADD');
        decisions = grayZone.map((g) => ({ candidateId: g.candidateId, action: 'ADD' as const }));
      }

      for (const dec of decisions) {
        const entry = grayCandidateMap.get(dec.candidateId);
        if (!entry) continue;

        if (dec.action === 'NOOP') {
          summary.nooped += 1;
          continue;
        }

        if (dec.action === 'UPDATE' && dec.targetFactId) {
          const text = (dec.mergedText ?? entry.candidate.text).slice(0, 240);
          await this.repo.updateFact(userId, dec.targetFactId, {
            text,
            importance: Math.max(0.1, Math.min(1, entry.candidate.importance)),
            emb: entry.vec
              ? { model: 'gemini-embedding-2', dim: 768, v: Array.from(entry.vec) }
              : undefined,
            updatedAt: now,
          });
          summary.updated += 1;
          continue;
        }

        if (dec.action === 'SUPERSEDE' && dec.targetFactId) {
          const newId = randomUUID();
          const newCandidate: ExtractedFactCandidate = {
            ...entry.candidate,
            text: (dec.mergedText ?? entry.candidate.text).slice(0, 240),
          };
          await this.insertNewFact(userId, newId, newCandidate, entry.vec, source, now);
          await this.repo.updateFact(userId, dec.targetFactId, {
            status: 'superseded',
            validTo: now,
            supersededBy: newId,
            updatedAt: now,
          });
          summary.superseded += 1;
          continue;
        }

        await this.insertNewFact(userId, randomUUID(), entry.candidate, entry.vec, source, now);
        summary.added += 1;
      }
    }

    return summary;
  }

  private async insertNewFact(
    userId: string,
    factId: string,
    candidate: ExtractedFactCandidate,
    vec: Float32Array | undefined,
    source: Omit<MemoryFactSource, 'recordedAt'>,
    now: Date,
  ): Promise<void> {
    const fact: MemoryFact = {
      _id: factId,
      userId,
      kind: candidate.kind,
      text: candidate.text.slice(0, 240),
      scope: candidate.scope,
      importance: Math.max(0.1, Math.min(1, candidate.importance)),
      confidence: Math.max(0.1, Math.min(1, candidate.confidence)),
      status: 'active',
      emb: vec
        ? { model: 'gemini-embedding-2', dim: 768, v: Array.from(vec) }
        : undefined,
      source: { ...source, recordedAt: now },
      validFrom: now,
      accessCount: 0,
      lastAccessedAt: now,
      createdAt: now,
      updatedAt: now,
    };
    await this.repo.insertFact(fact);
    await this.repo.appendAudit({
      _id: randomUUID(),
      userId,
      actor: source.origin === 'explicit_tool' ? 'user' : 'system',
      action: 'fact_add',
      targetId: factId,
      summary: fact.text.slice(0, 100),
      ts: now,
    });
  }
}
