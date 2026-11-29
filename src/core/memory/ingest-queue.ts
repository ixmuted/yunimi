import { LIMITS } from '../../config/limits.config.js';
import { logger } from '../../shared/logger.js';
import type { IMemoryRepository, MemoryQueueItem } from '../ports/memory.port.js';

export class MemoryIngestQueue {
  private readonly buffer: MemoryQueueItem[] = [];
  private paused = false;

  constructor(
    private readonly repo: IMemoryRepository,
    private readonly maxItems: number = LIMITS.MEMORY_V2.INGEST_QUEUE_MAX_ITEMS,
  ) {}

  enqueue(item: MemoryQueueItem): boolean {
    if (this.paused) return false;
    if (this.buffer.length >= this.maxItems) {
      this.buffer.shift();
    }
    this.buffer.push(item);
    if (this.buffer.length >= 25) {
      void this.flushToMongo();
    }
    return true;
  }

  async flushToMongo(): Promise<number> {
    if (this.buffer.length === 0) return 0;
    const batch = this.buffer.splice(0, this.buffer.length);
    try {
      await this.repo.enqueueQueueBatch(batch);
      return batch.length;
    } catch (err) {
      logger.warn({ err, count: batch.length }, 'Failed to mirror memory_queue batch to Mongo');
      return 0;
    }
  }

  drainLocal(limit: number): MemoryQueueItem[] {
    return this.buffer.splice(0, limit);
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
  }

  isPaused(): boolean {
    return this.paused;
  }

  get size(): number {
    return this.buffer.length;
  }
}
