import type { GoogleGenAI } from '@google/genai';
import { MODELS } from '../../config/models.config.js';
import type { FileSearchChunk, IFileSearchPort } from '../../core/ports/files.port.js';
import { logger } from '../../shared/logger.js';
import { GeminiRetryCircuit } from './retry-circuit.js';

/**
 * Optional Owner-Server File Search backed by `gemini-embedding-2`.
 * Supports querying a Gemini File Search store and generating multimodal embeddings.
 */
export class GeminiFileSearchAdapter implements IFileSearchPort {
  private readonly circuit: GeminiRetryCircuit;

  constructor(
    private readonly client: GoogleGenAI,
    circuit?: GeminiRetryCircuit,
  ) {
    this.circuit = circuit ?? new GeminiRetryCircuit({ name: 'gemini-file-search', maxRetries: 2 });
  }

  async embedText(text: string): Promise<number[]> {
    const res = await this.circuit.execute(() =>
      this.client.models.embedContent({
        model: MODELS.EMBEDDING,
        contents: text,
      }),
    );
    const values = res.embeddings?.[0]?.values ?? [];
    return values;
  }

  async search(
    query: string,
    storeName: string,
    topK = 3,
  ): Promise<FileSearchChunk[]> {
    try {
      const rawClient = this.client as unknown as {
        fileSearchStores?: {
          query?(params: Record<string, unknown>): Promise<Record<string, unknown>>;
        };
      };

      if (rawClient.fileSearchStores?.query) {
        const res = await this.circuit.execute(() =>
          rawClient.fileSearchStores!.query!({
            name: storeName,
            query,
            topK,
            embeddingModel: MODELS.EMBEDDING,
          }),
        );
        const chunks = Array.isArray(res['chunks']) ? res['chunks'] : [];
        return chunks.slice(0, topK).map((c) => {
          const obj = c as Record<string, unknown>;
          return {
            text: String(obj['text'] ?? obj['content'] ?? ''),
            sourceTitle: typeof obj['title'] === 'string' ? obj['title'] : undefined,
            sourceUri: typeof obj['uri'] === 'string' ? obj['uri'] : undefined,
            score: typeof obj['score'] === 'number' ? obj['score'] : undefined,
          };
        });
      }

      // Verify embedding model connectivity as fallback when native store query is handled inline via tool
      await this.embedText(query);
      return [];
    } catch (err) {
      logger.warn({ err, storeName }, 'Owner-Server File Search lookup failed');
      return [];
    }
  }
}
