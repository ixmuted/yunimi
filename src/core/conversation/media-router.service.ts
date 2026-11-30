import { parseOwnerGuildIds } from '../../config/env.schema.js';
import { LIMITS } from '../../config/limits.config.js';
import { ConcurrencySemaphore } from '../../shared/async.helpers.js';
import { LruCache } from '../../shared/lru-cache.js';
import { logger } from '../../shared/logger.js';
import type { IFilesPort } from '../ports/files.port.js';
import type { LlmMediaPart } from '../ports/llm.port.js';
import type { NormalizedMediaItem, NormalizedMessage } from '../ports/transport.port.js';

export interface MediaRoutingResult {
  parts: LlmMediaPart[];
  warnings: string[];
  notes: string[];
}

const SPREADSHEET_MIMES = new Set([
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-excel',
  'text/csv',
]);

const DOCUMENT_MIMES = new Set([
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/msword',
]);

export class MediaRouterService {
  private readonly globalUploadSemaphore: ConcurrencySemaphore;
  private readonly userUploadSemaphores = new Map<string, ConcurrencySemaphore>();
  private readonly userCooldowns: LruCache<string, number>;
  private readonly ownerGuildIds: ReadonlySet<string>;
  private mediaUploadsPaused = false;

  constructor(
    ownerGuildIds: string | ReadonlySet<string>,
    private readonly filesPort: IFilesPort,
  ) {
    this.ownerGuildIds = parseOwnerGuildIds(ownerGuildIds);
    this.globalUploadSemaphore = new ConcurrencySemaphore(
      LIMITS.MEDIA.MAX_CONCURRENT_UPLOADS_GLOBAL,
    );
    this.userCooldowns = new LruCache(
      LIMITS.CACHE.QUOTA_MAX_ENTRIES,
      LIMITS.MEDIA.USER_UPLOAD_COOLDOWN_MS,
    );
  }

  setUploadsPaused(paused: boolean): void {
    this.mediaUploadsPaused = paused;
  }

  isUploadsPaused(): boolean {
    return this.mediaUploadsPaused;
  }

  private getUserSemaphore(userId: string): ConcurrencySemaphore {
    let sem = this.userUploadSemaphores.get(userId);
    if (!sem) {
      sem = new ConcurrencySemaphore(LIMITS.MEDIA.MAX_CONCURRENT_UPLOADS_PER_USER);
      this.userUploadSemaphores.set(userId, sem);
    }
    return sem;
  }

  async routeMedia(message: NormalizedMessage): Promise<MediaRoutingResult> {
    const warnings: string[] = [...message.mediaWarnings];
    const notes: string[] = [];

    // Strict Owner-Server gate
    if (!message.guildId || !this.ownerGuildIds.has(message.guildId)) {
      return { parts: [], warnings, notes };
    }

    const allItems: NormalizedMediaItem[] = [
      ...message.media,
      ...(message.replyContext?.media ?? []),
      ...message.forwards.flatMap((f) => f.media),
    ];

    if (allItems.length === 0) {
      return { parts: [], warnings, notes };
    }

    if (this.mediaUploadsPaused) {
      warnings.push(
        'Media uploads are temporarily paused due to high memory pressure; answering text only.',
      );
      return { parts: [], warnings, notes };
    }

    // Separate emojis (cap 5) from standard attachments/media (cap 4)
    const emojis = allItems
      .filter((item) => item.kind === 'emoji')
      .slice(0, LIMITS.MEDIA.MAX_CUSTOM_EMOJIS_PER_TURN);
    const nonEmojis = allItems.filter((item) => item.kind !== 'emoji');
    const boundedAttachments = nonEmojis.slice(0, LIMITS.MEDIA.MAX_ATTACHMENTS_PER_TURN);

    if (nonEmojis.length > LIMITS.MEDIA.MAX_ATTACHMENTS_PER_TURN) {
      warnings.push(
        `Only the first ${LIMITS.MEDIA.MAX_ATTACHMENTS_PER_TURN} media files were included.`,
      );
    }

    const selected = [...boundedAttachments, ...emojis];
    const parts: LlmMediaPart[] = [];
    const userSem = this.getUserSemaphore(message.authorId);
    const now = Date.now();
    let uploadCooldownHit = false;
    let didFilesApiUpload = false;

    for (const item of selected) {
      // Lottie stickers or text-only metadata items
      if (item.metadataText && !item.url) {
        notes.push(item.metadataText);
        continue;
      }

      if (item.sizeBytes > LIMITS.MEDIA.MAX_FILES_API_BYTES) {
        warnings.push(`Skipped ${item.fileName}: exceeds 50 MB Files API limit.`);
        continue;
      }

      if (
        item.kind === 'video' &&
        item.durationSeconds !== undefined &&
        item.durationSeconds > LIMITS.MEDIA.MAX_VIDEO_DURATION_SEC
      ) {
        warnings.push(`Skipped ${item.fileName}: exceeds 10-minute video limit.`);
        continue;
      }

      if (
        (item.kind === 'audio' || item.kind === 'voice') &&
        item.durationSeconds !== undefined &&
        item.durationSeconds > LIMITS.MEDIA.MAX_AUDIO_DURATION_SEC
      ) {
        warnings.push(`Skipped ${item.fileName}: exceeds 5-minute audio limit.`);
        continue;
      }

      const processingMode: 'static' | 'agentic' | undefined =
        item.kind === 'video'
          ? (item.durationSeconds ?? 0) >= LIMITS.MEDIA.VIDEO_AGENTIC_THRESHOLD_SEC
            ? 'agentic'
            : 'static'
          : undefined;

      const isDocument = DOCUMENT_MIMES.has(item.mimeType);
      const isSpreadsheet = SPREADSHEET_MIMES.has(item.mimeType);

      const resolution: 'low' | 'medium' | 'high' | undefined =
        isDocument || isSpreadsheet ? 'low' : undefined;

      const pageOptions = isDocument
        ? {
            startPage: 1,
            endPage: LIMITS.MEDIA.DOC_PAGES_PER_SLICE,
            contentLayers: ['page_text' as const],
          }
        : undefined;

      const spreadsheetOptions = isSpreadsheet
        ? {
            sheetIndex: 1,
            visibleCells: 'A1:Z200',
            contentLayers: ['data' as const, 'formulas' as const],
          }
        : undefined;

      // Small images/GIFs/stickers/emojis <= 15 MB can be passed directly by URL;
      // larger files, videos, audio/voice, and documents stream through Gemini Files API (zero RAM heap buffering).
      const useDirectUrl =
        item.sizeBytes <= LIMITS.MEDIA.MAX_INLINE_BYTES &&
        (item.kind === 'image' ||
          item.kind === 'gif' ||
          item.kind === 'sticker' ||
          item.kind === 'emoji');

      if (useDirectUrl) {
        if (item.metadataText) notes.push(item.metadataText);
        parts.push({
          kind: 'url',
          mimeType: item.mimeType,
          uri: item.url,
          fileName: item.fileName,
        });
        continue;
      }

      // Enforce 5s cooldown ONLY for heavy Render -> Gemini Files API uploads (not zero-load direct URLs)
      const lastUpload = this.userCooldowns.get(message.authorId);
      if (lastUpload !== undefined && now - lastUpload < LIMITS.MEDIA.USER_UPLOAD_COOLDOWN_MS) {
        if (!uploadCooldownHit) {
          uploadCooldownHit = true;
          warnings.push('Large file upload cooldown (5s) active; skipped heavy attachment.');
        }
        continue;
      }

      try {
        didFilesApiUpload = true;
        const uploaded = await this.globalUploadSemaphore.run(() =>
          userSem.run(() =>
            this.filesPort.uploadFromUrl({
              sourceUrl: item.url,
              mimeType: item.mimeType,
              displayName: item.fileName,
              sizeBytes: item.sizeBytes,
              sourceCacheKey: item.url,
            }),
          ),
        );

        parts.push({
          kind: 'file_uri',
          mimeType: uploaded.mimeType,
          uri: uploaded.uri,
          fileName: item.fileName,
          processingMode,
          resolution,
          pageOptions,
          spreadsheetOptions,
        });
      } catch (err) {
        logger.warn({ err, fileName: item.fileName }, 'Failed to stream media to Gemini Files API');
        warnings.push(`Could not process ${item.fileName}.`);
      }
    }

    if (didFilesApiUpload) {
      this.userCooldowns.set(message.authorId, now);
    }

    // Clean up idle per-user semaphores
    if (userSem.activeCount === 0 && userSem.pendingCount === 0) {
      this.userUploadSemaphores.delete(message.authorId);
    }

    return { parts, warnings, notes };
  }

  sweep(): number {
    let cleaned = this.userCooldowns.sweepExpired();
    for (const [uid, sem] of this.userUploadSemaphores.entries()) {
      if (sem.activeCount === 0 && sem.pendingCount === 0) {
        this.userUploadSemaphores.delete(uid);
        cleaned += 1;
      }
    }
    return cleaned;
  }
}
