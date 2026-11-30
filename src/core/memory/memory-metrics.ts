import { logger } from '../../shared/logger.js';

export type MemoryStageName =
  | 'warmup'
  | 'embed'
  | 'ram_rank'
  | 'l2_vector'
  | 'guild_load'
  | 'episodic'
  | 'prompt_assembly'
  | 'total_memory'
  | 'post_reply_lag';

export interface StagePercentiles {
  readonly count: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
}

export interface MemoryMetricsCounters {
  l1Hit: number;
  l1Partial: number;
  l2Called: number;
  lexicalFallback: number;
  deadlineHit: number;
  coldLoad: number;
  trivialEmbedSkipped: number;
  evictions: number;
  degradedEnter: number;
  degradedExit: number;
  bgLlmExtract: number;
  bgLlmReconcile: number;
  bgLlmCard: number;
  bgLlmConsolidate: number;
  bgLlmSkippedBudget: number;
  postReplyErrors: number;
}

export interface MemoryMetricsSnapshot {
  readonly counters: Readonly<MemoryMetricsCounters>;
  readonly stages: Readonly<Record<MemoryStageName, StagePercentiles>>;
}

const MAX_SAMPLES = 256;

class RollingLatencyBuffer {
  private readonly buf = new Float64Array(MAX_SAMPLES);
  private cursor = 0;
  private filled = 0;

  push(ms: number): void {
    this.buf[this.cursor] = Math.max(0, ms);
    this.cursor = (this.cursor + 1) % MAX_SAMPLES;
    if (this.filled < MAX_SAMPLES) this.filled += 1;
  }

  percentiles(): StagePercentiles {
    if (this.filled === 0) {
      return { count: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0 };
    }
    const sorted = Array.from(this.buf.subarray(0, this.filled)).sort((a, b) => a - b);
    const pick = (p: number): number => {
      const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
      return Math.round((sorted[idx] ?? 0) * 100) / 100;
    };
    return {
      count: this.filled,
      p50Ms: pick(50),
      p95Ms: pick(95),
      p99Ms: pick(99),
    };
  }

  reset(): void {
    this.cursor = 0;
    this.filled = 0;
  }
}

const STAGE_NAMES: readonly MemoryStageName[] = [
  'warmup',
  'embed',
  'ram_rank',
  'l2_vector',
  'guild_load',
  'episodic',
  'prompt_assembly',
  'total_memory',
  'post_reply_lag',
];

/**
 * Low-overhead observability for Memory v2.2:
 * - Fixed-size ring buffers (0 unbounded allocations)
 * - Logs at most 1 aggregated summary line per minute at info level
 * - Exposes cheap JSON snapshot for /health
 */
export class MemoryMetricsCollector {
  private readonly stages = new Map<MemoryStageName, RollingLatencyBuffer>();
  private readonly counters: MemoryMetricsCounters = {
    l1Hit: 0,
    l1Partial: 0,
    l2Called: 0,
    lexicalFallback: 0,
    deadlineHit: 0,
    coldLoad: 0,
    trivialEmbedSkipped: 0,
    evictions: 0,
    degradedEnter: 0,
    degradedExit: 0,
    bgLlmExtract: 0,
    bgLlmReconcile: 0,
    bgLlmCard: 0,
    bgLlmConsolidate: 0,
    bgLlmSkippedBudget: 0,
    postReplyErrors: 0,
  };
  private timer: NodeJS.Timeout | null = null;
  private lastLoggedTurns = 0;

  constructor() {
    for (const name of STAGE_NAMES) {
      this.stages.set(name, new RollingLatencyBuffer());
    }
  }

  recordStage(stage: MemoryStageName, ms: number): void {
    this.stages.get(stage)?.push(ms);
  }

  inc(key: keyof MemoryMetricsCounters, delta = 1): void {
    this.counters[key] += delta;
  }

  snapshot(): MemoryMetricsSnapshot {
    const stagesOut = {} as Record<MemoryStageName, StagePercentiles>;
    for (const name of STAGE_NAMES) {
      stagesOut[name] = this.stages.get(name)!.percentiles();
    }
    return {
      counters: { ...this.counters },
      stages: stagesOut,
    };
  }

  reset(): void {
    for (const key of Object.keys(this.counters) as Array<keyof MemoryMetricsCounters>) {
      this.counters[key] = 0;
    }
    for (const buf of this.stages.values()) {
      buf.reset();
    }
    this.lastLoggedTurns = 0;
  }

  startPeriodicSummary(intervalMs = 60_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      const snap = this.snapshot();
      const totalTurns = snap.stages.total_memory.count;
      if (totalTurns === 0 || totalTurns === this.lastLoggedTurns) return;
      this.lastLoggedTurns = totalTurns;
      logger.info(
        {
          totalMemP50Ms: snap.stages.total_memory.p50Ms,
          totalMemP95Ms: snap.stages.total_memory.p95Ms,
          ramRankP95Ms: snap.stages.ram_rank.p95Ms,
          l1Hit: snap.counters.l1Hit,
          l2Called: snap.counters.l2Called,
          coldLoad: snap.counters.coldLoad,
          deadlineHit: snap.counters.deadlineHit,
          lexicalFallback: snap.counters.lexicalFallback,
          bgLlm: {
            extract: snap.counters.bgLlmExtract,
            reconcile: snap.counters.bgLlmReconcile,
            card: snap.counters.bgLlmCard,
            consolidate: snap.counters.bgLlmConsolidate,
          },
        },
        'Memory v2 periodic summary',
      );
    }, intervalMs);
    this.timer.unref();
  }

  stopPeriodicSummary(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

export const memoryMetrics = new MemoryMetricsCollector();
