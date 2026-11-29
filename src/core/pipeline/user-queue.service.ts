import { LIMITS } from '../../config/limits.config.js';
import { logger } from '../../shared/logger.js';
import type { NormalizedMessage } from '../ports/transport.port.js';

interface UserQueueEntry {
  pending: NormalizedMessage[];
  processing: boolean;
  batchTimer: NodeJS.Timeout | null;
  startedAt: number | null;
}

export type BatchProcessor = (messages: NormalizedMessage[]) => Promise<void>;

export class UserQueueService {
  private readonly queues = new Map<string, UserQueueEntry>();

  constructor(
    private readonly processor: BatchProcessor,
    private readonly maxDepth: number = LIMITS.QUEUE.MAX_USER_DEPTH,
    private readonly batchDelayMs: number = LIMITS.QUEUE.BATCH_DELAY_MS,
  ) {}

  enqueue(message: NormalizedMessage): { accepted: boolean; depth: number } {
    let entry = this.queues.get(message.authorId);
    if (!entry) {
      if (this.queues.size >= LIMITS.QUEUE.MAX_ACTIVE_USER_QUEUES) {
        return { accepted: false, depth: this.maxDepth };
      }
      entry = {
        pending: [],
        processing: false,
        batchTimer: null,
        startedAt: null,
      };
      this.queues.set(message.authorId, entry);
    }

    if (entry.pending.length >= this.maxDepth) {
      return { accepted: false, depth: entry.pending.length };
    }

    entry.pending.push(message);

    if (!entry.processing) {
      if (entry.batchTimer) {
        clearTimeout(entry.batchTimer);
      }
      entry.batchTimer = setTimeout(() => {
        entry!.batchTimer = null;
        void this.drain(message.authorId);
      }, this.batchDelayMs);
      entry.batchTimer.unref();
    }

    return { accepted: true, depth: entry.pending.length };
  }

  private async drain(userId: string): Promise<void> {
    const entry = this.queues.get(userId);
    if (!entry || entry.processing) return;

    entry.processing = true;
    try {
      while (entry.pending.length > 0) {
        const batch = entry.pending.splice(0, entry.pending.length);
        entry.startedAt = Date.now();
        try {
          await this.processor(batch);
        } catch (err) {
          logger.error({ err, userId }, 'Unhandled error in user queue batch processor');
        } finally {
          entry.startedAt = null;
        }
      }
    } finally {
      entry.processing = false;
      if (entry.pending.length === 0 && !entry.batchTimer) {
        this.queues.delete(userId);
      }
    }
  }

  sweepStuckQueues(maxAgeMs: number = LIMITS.QUEUE.STUCK_TIMEOUT_MS): number {
    const now = Date.now();
    let swept = 0;

    for (const [userId, entry] of this.queues.entries()) {
      const isIdleEmpty = !entry.processing && entry.pending.length === 0 && !entry.batchTimer;
      const isStuck =
        entry.processing &&
        entry.startedAt !== null &&
        now - entry.startedAt > maxAgeMs;

      if (isIdleEmpty || isStuck) {
        if (entry.batchTimer) clearTimeout(entry.batchTimer);
        this.queues.delete(userId);
        swept += 1;
      }
    }

    return swept;
  }

  getStats(): { activeUserQueues: number; queuedMessages: number } {
    let queuedMessages = 0;
    for (const entry of this.queues.values()) {
      queuedMessages += entry.pending.length;
    }
    return {
      activeUserQueues: this.queues.size,
      queuedMessages,
    };
  }
}
