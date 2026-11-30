import { logger } from '../../shared/logger.js';
import { memoryMetrics } from './memory-metrics.js';

interface QueuedTask {
  readonly label: string;
  readonly enqueuedAt: number;
  readonly run: () => Promise<void>;
}

/**
 * Bounded fire-and-forget post-reply task queue:
 * - Moves history append, session-batcher enqueue, and usage recording off the LLM slot
 * - Caps pending tasks (default 500) and concurrency (default 8) to protect Render's 300 MB heap
 * - Never throws into the reply path; logs failures cleanly
 */
export class PostReplyQueue {
  private readonly queue: QueuedTask[] = [];
  private active = 0;
  private dropped = 0;

  constructor(
    private readonly maxPending = 500,
    private readonly maxConcurrency = 8,
  ) {}

  enqueue(label: string, run: () => Promise<void>): boolean {
    if (this.queue.length >= this.maxPending) {
      this.dropped += 1;
      logger.warn({ label, pending: this.queue.length }, 'PostReplyQueue full; dropping oldest task');
      this.queue.shift();
    }
    this.queue.push({ label, enqueuedAt: Date.now(), run });
    this.pump();
    return true;
  }

  private pump(): void {
    while (this.active < this.maxConcurrency && this.queue.length > 0) {
      const task = this.queue.shift()!;
      this.active += 1;
      const lagMs = Date.now() - task.enqueuedAt;
      memoryMetrics.recordStage('post_reply_lag', lagMs);

      void task
        .run()
        .catch((err) => {
          memoryMetrics.inc('postReplyErrors');
          logger.warn({ err, label: task.label }, 'PostReplyQueue task failed');
        })
        .finally(() => {
          this.active = Math.max(0, this.active - 1);
          this.pump();
        });
    }
  }

  async drain(timeoutMs = 3_000): Promise<void> {
    if (this.active === 0 && this.queue.length === 0) return;
    const deadline = Date.now() + timeoutMs;
    while ((this.active > 0 || this.queue.length > 0) && Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 25);
        t.unref();
      });
    }
  }

  get pendingCount(): number {
    return this.queue.length;
  }

  get activeCount(): number {
    return this.active;
  }

  get droppedCount(): number {
    return this.dropped;
  }
}
