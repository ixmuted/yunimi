import type { Content, GoogleGenAI } from '@google/genai';
import { LIMITS } from '../../config/limits.config.js';
import { MODELS } from '../../config/models.config.js';
import type { EmbeddingInput, IEmbeddingPort } from '../../core/ports/memory.port.js';
import { logger } from '../../shared/logger.js';
import { LruCache } from '../../shared/lru-cache.js';
import { GeminiKeyPool } from './key-pool.js';

/**
 * Gemini Embedding 2 Matryoshka adapter (`outputDimensionality: 768`, auto-normalized).
 * - Rotates automatically across all healthy keys in GeminiKeyPool.
 * - Enforces MAX_CONCURRENT_EMBEDDINGS (8) semaphore with fast-fail timeout on embedQuery
 *   so bursts gracefully fall back to L1 lexical ranking instead of piling up Promises.
 */
export class GeminiEmbeddingAdapter implements IEmbeddingPort {
  public readonly model = MODELS.EMBEDDING;
  public readonly dimensions = LIMITS.MEMORY_V2.EMBEDDING_DIM;
  private readonly pool: GeminiKeyPool;
  private readonly maxConcurrent: number;
  private activeCalls = 0;
  private readonly waiters: Array<() => void> = [];
  private readonly inflightQueries = new Map<string, Promise<Float32Array | null>>();
  private readonly recentQueries = new LruCache<string, Float32Array>(128, 60_000);

  constructor(
    clientOrPool: GoogleGenAI | GeminiKeyPool,
    maxConcurrent: number = LIMITS.MEMORY_V2.MAX_CONCURRENT_EMBEDDINGS,
  ) {
    this.pool =
      clientOrPool instanceof GeminiKeyPool
        ? clientOrPool
        : new GeminiKeyPool({
            apiKeys: ['injected-single-client'],
            clientFactory: () => clientOrPool,
          });
    this.maxConcurrent = maxConcurrent;
  }

  sweepCache(): number {
    return this.recentQueries.sweepExpired();
  }

  clearCache(): void {
    this.recentQueries.clear();
  }

  getCacheSize(): number {
    return this.recentQueries.size;
  }

  private async acquireSlot(timeoutMs?: number): Promise<boolean> {
    if (this.activeCalls < this.maxConcurrent) {
      this.activeCalls += 1;
      return true;
    }

    return new Promise<boolean>((resolve) => {
      let settled = false;
      const wake = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        this.activeCalls += 1;
        resolve(true);
      };
      this.waiters.push(wake);

      const timer =
        timeoutMs !== undefined
          ? setTimeout(() => {
              if (settled) return;
              settled = true;
              const idx = this.waiters.indexOf(wake);
              if (idx >= 0) this.waiters.splice(idx, 1);
              resolve(false);
            }, timeoutMs)
          : null;
      timer?.unref();
    });
  }

  private releaseSlot(): void {
    this.activeCalls = Math.max(0, this.activeCalls - 1);
    const next = this.waiters.shift();
    if (next) next();
  }

  async embedQuery(text: string): Promise<Float32Array | null> {
    const trimmed = text.trim();
    if (!trimmed) return null;

    const cacheKey = trimmed.toLowerCase().slice(0, 256);
    const cached = this.recentQueries.get(cacheKey);
    if (cached) return cached;

    const existingInflight = this.inflightQueries.get(cacheKey);
    if (existingInflight) return existingInflight;

    const promise = this.runEmbedQuery(trimmed, cacheKey).finally(() => {
      this.inflightQueries.delete(cacheKey);
    });
    this.inflightQueries.set(cacheKey, promise);
    return promise;
  }

  private async runEmbedQuery(trimmed: string, cacheKey: string): Promise<Float32Array | null> {
    const acquired = await this.acquireSlot(LIMITS.MEMORY_V2.PREFETCH_TIMEOUT_MS);
    if (!acquired) {
      logger.debug('embedQuery fast-failed on concurrency semaphore; falling back to lexical');
      return null;
    }

    try {
      const content: Content = {
        parts: [{ text: `task: search result | query: ${trimmed}` }],
      };
      const res = await this.pool.executeSingleModel(this.model, (client) =>
        client.models.embedContent({
          model: this.model,
          contents: [content],
          config: {
            outputDimensionality: this.dimensions,
          },
        }),
      );
      const values = res.embeddings?.[0]?.values;
      if (!values || values.length !== this.dimensions) return null;
      const vec = new Float32Array(values);
      this.recentQueries.set(cacheKey, vec);
      return vec;
    } catch (err) {
      logger.debug({ err }, 'embedQuery failed; caller will use lexical fallback');
      return null;
    } finally {
      this.releaseSlot();
    }
  }

  async embedDocuments(
    inputs: readonly EmbeddingInput[],
  ): Promise<ReadonlyMap<string, Float32Array>> {
    const out = new Map<string, Float32Array>();
    if (inputs.length === 0) return out;

    await this.acquireSlot();

    const contents: Content[] = inputs.map((item) => ({
      parts: [
        {
          text: `${item.instruction ?? 'title: memory | text: '}${item.text.trim()}`,
        },
      ],
    }));

    try {
      const res = await this.pool.executeSingleModel(this.model, (client) =>
        client.models.embedContent({
          model: this.model,
          contents,
          config: {
            outputDimensionality: this.dimensions,
          },
        }),
      );
      const embeddings = res.embeddings ?? [];
      if (embeddings.length === inputs.length) {
        for (let i = 0; i < inputs.length; i++) {
          const vals = embeddings[i]?.values;
          if (vals && vals.length === this.dimensions) {
            out.set(inputs[i]!.id, new Float32Array(vals));
          }
        }
      } else {
        // Fallback: if SDK/API collapsed multiple inputs into a single aggregated vector, embed individually
        logger.debug(
          { expected: inputs.length, received: embeddings.length },
          'embedDocuments cardinality mismatch; falling back to per-item embedding',
        );
        for (let i = 0; i < inputs.length; i++) {
          try {
            const single = await this.pool.executeSingleModel(this.model, (client) =>
              client.models.embedContent({
                model: this.model,
                contents: [contents[i]!],
                config: { outputDimensionality: this.dimensions },
              }),
            );
            const vals = single.embeddings?.[0]?.values;
            if (vals && vals.length === this.dimensions) {
              out.set(inputs[i]!.id, new Float32Array(vals));
            }
          } catch {
            // Skip failed single item without failing entire batch
          }
        }
      }
    } catch (err) {
      logger.warn({ err, count: inputs.length }, 'embedDocuments batch failed');
    } finally {
      this.releaseSlot();
    }

    return out;
  }
}
