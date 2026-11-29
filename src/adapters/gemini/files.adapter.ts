import { createWriteStream } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { GoogleGenAI } from '@google/genai';
import { LIMITS } from '../../config/limits.config.js';
import type {
  FileUploadRequest,
  IFilesPort,
  UploadedFileRef,
} from '../../core/ports/files.port.js';
import { ExternalServiceError } from '../../shared/errors.js';
import { LruCache } from '../../shared/lru-cache.js';
import { logger } from '../../shared/logger.js';
import { GeminiRetryCircuit } from './retry-circuit.js';

/**
 * Zero-RAM streaming uploader from Discord CDN or .txt buffers to Gemini Files API.
 * Uses temporary disk files (cleaned up immediately in finally) and caches returned URIs
 * for 47 hours in a bounded LRU (max 300).
 */
export class GeminiFilesAdapter implements IFilesPort {
  private readonly uriCache: LruCache<string, UploadedFileRef>;
  private readonly circuit: GeminiRetryCircuit;

  constructor(
    private readonly client: GoogleGenAI,
    circuit?: GeminiRetryCircuit,
  ) {
    this.uriCache = new LruCache(
      LIMITS.CACHE.FILES_URI_MAX_ENTRIES,
      LIMITS.CACHE.FILES_URI_TTL_MS,
    );
    this.circuit = circuit ?? new GeminiRetryCircuit({ name: 'gemini-files', maxRetries: 2 });
  }

  async uploadFromUrl(request: FileUploadRequest): Promise<UploadedFileRef> {
    const cacheKey = request.sourceCacheKey ?? request.sourceUrl;
    const cached = this.uriCache.get(cacheKey);
    if (cached && cached.state === 'ACTIVE') {
      return cached;
    }

    const tempDir = await mkdtemp(join(tmpdir(), 'yunimi-media-'));
    const safeName =
      request.displayName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'upload.bin';
    const tempFilePath = join(tempDir, safeName);

    try {
      const response = await fetch(request.sourceUrl);
      if (!response.ok || !response.body) {
        throw new ExternalServiceError(
          `Failed to stream media from source URL (HTTP ${response.status})`,
          { status: response.status },
        );
      }

      const nodeReadable = Readable.fromWeb(
        response.body as unknown as import('node:stream/web').ReadableStream,
      );
      await pipeline(nodeReadable, createWriteStream(tempFilePath));

      const uploaded = await this.circuit.execute(() =>
        this.client.files.upload({
          file: tempFilePath,
          config: {
            mimeType: request.mimeType,
            displayName: request.displayName,
          },
        }),
      );

      const ref: UploadedFileRef = {
        uri: uploaded.uri ?? '',
        name: uploaded.name ?? safeName,
        mimeType: uploaded.mimeType ?? request.mimeType,
        sizeBytes: Number(uploaded.sizeBytes ?? request.sizeBytes) || request.sizeBytes,
        state: (uploaded.state as UploadedFileRef['state']) ?? 'ACTIVE',
        expiresAt: uploaded.expirationTime ? new Date(uploaded.expirationTime) : undefined,
      };

      if (ref.uri) {
        this.uriCache.set(cacheKey, ref);
      }

      logger.info(
        { fileName: request.displayName, mimeType: ref.mimeType, sizeBytes: ref.sizeBytes },
        'Uploaded media to Gemini Files API via zero-RAM stream',
      );
      return ref;
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async uploadTextBuffer(content: string, displayName: string): Promise<UploadedFileRef> {
    const tempDir = await mkdtemp(join(tmpdir(), 'yunimi-txt-'));
    const safeName =
      (displayName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64) || 'transcript') +
      (displayName.endsWith('.txt') ? '' : '.txt');
    const tempFilePath = join(tempDir, safeName);
    const sizeBytes = Buffer.byteLength(content, 'utf8');

    try {
      await writeFile(tempFilePath, content, 'utf8');
      const uploaded = await this.circuit.execute(() =>
        this.client.files.upload({
          file: tempFilePath,
          config: {
            mimeType: 'text/plain',
            displayName: safeName,
          },
        }),
      );

      return {
        uri: uploaded.uri ?? '',
        name: uploaded.name ?? safeName,
        mimeType: uploaded.mimeType ?? 'text/plain',
        sizeBytes: Number(uploaded.sizeBytes ?? sizeBytes) || sizeBytes,
        state: (uploaded.state as UploadedFileRef['state']) ?? 'ACTIVE',
        expiresAt: uploaded.expirationTime ? new Date(uploaded.expirationTime) : undefined,
      };
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async getFile(name: string): Promise<UploadedFileRef | null> {
    try {
      const file = await this.circuit.execute(() => this.client.files.get({ name }));
      return {
        uri: file.uri ?? '',
        name: file.name ?? name,
        mimeType: file.mimeType ?? 'application/octet-stream',
        sizeBytes: Number(file.sizeBytes ?? 0) || 0,
        state: (file.state as UploadedFileRef['state']) ?? 'ACTIVE',
        expiresAt: file.expirationTime ? new Date(file.expirationTime) : undefined,
      };
    } catch {
      return null;
    }
  }

  async deleteFile(name: string): Promise<void> {
    await this.circuit.execute(() => this.client.files.delete({ name }));
  }

  sweepCache(): number {
    return this.uriCache.sweepExpired();
  }

  clearCache(): void {
    this.uriCache.clear();
  }

  getCacheSize(): number {
    return this.uriCache.size;
  }
}
