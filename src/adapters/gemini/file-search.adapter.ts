import type { GoogleGenAI } from '@google/genai';
import { MODELS } from '../../config/models.config.js';
import type { FileSearchChunk, IFileSearchPort } from '../../core/ports/files.port.js';
import { logger } from '../../shared/logger.js';
import { GeminiRetryCircuit } from './retry-circuit.js';

/**
 * Optional Gemini File Search adapter (only used when explicitly configured with a paid store).
 * Never burns fallback embedding calls when standalone `fileSearchStores.query` is unavailable.
 */
export class GeminiFileSearchAdapter implements IFileSearchPort {
  private readonly circuit: GeminiRetryCircuit;

  constructor(
    private readonly client: GoogleGenAI,
    circuit?: GeminiRetryCircuit,
  ) {
    this.circuit = circuit ?? new GeminiRetryCircuit({ name: 'gemini-file-search', maxRetries: 2 });
  }

  async search(
    query: string,
    storeName: string,
    topK = 3,
  ): Promise<FileSearchChunk[]> {
    if (!query.trim() || !storeName.trim()) return [];
    try {
      const rawClient = this.client as unknown as {
        fileSearchStores?: {
          query?(params: Record<string, unknown>): Promise<Record<string, unknown>>;
        };
      };

      if (!rawClient.fileSearchStores?.query) {
        return [];
      }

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
    } catch (err) {
      logger.warn({ err, storeName }, 'Owner-Server File Search lookup failed');
      return [];
    }
  }
}
