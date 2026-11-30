import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks';
import type { Client } from 'discord.js';
import { LIMITS } from '../config/limits.config.js';
import { logger } from '../shared/logger.js';
import { triggerEmergencyCacheSweep } from '../transport/discord/client.factory.js';

export type WatchdogState = 'normal' | 'warn' | 'high' | 'critical';

export interface MemoryWatchdogDeps {
  discordClient: Client;
  ownerGuildId: string | ReadonlySet<string>;
  flushNonEssentialCaches: () => void;
  flushAllOptionalCaches: () => void;
  onMediaUploadsPausedChange: (paused: boolean) => void;
  onMemoryWarn?: () => void;
  onMemoryHigh?: () => void;
  onMemoryCritical?: () => void;
  onMemoryRecover?: () => void;
  onDegradedModeChange?: (degraded: boolean) => void;
  intervalMs?: number;
  warnThresholdMb?: number;
  highThresholdMb?: number;
  criticalThresholdMb?: number;
  recoverThresholdMb?: number;
  eventLoopLagDegradeMs?: number;
  eventLoopLagRecoverMs?: number;
  getRssMb?: () => number;
  getEventLoopP99Ms?: () => number;
}

const BYTES_PER_MB = 1024 * 1024;
const defaultGetRssMb = (): number =>
  Math.round((process.memoryUsage().rss / BYTES_PER_MB) * 100) / 100;

export class MemoryWatchdogJob {
  private readonly log = logger.child({ module: 'memory-watchdog-job' });
  private readonly intervalMs: number;
  private readonly warnMb: number;
  private readonly highMb: number;
  private readonly criticalMb: number;
  private readonly recoverMb: number;
  private readonly lagDegradeMs: number;
  private readonly lagRecoverMs: number;
  private readonly readRssMb: () => number;
  private readonly readLagP99Ms: () => number;

  private readonly elMonitor: IntervalHistogram | null;
  private timer: NodeJS.Timeout | null = null;
  private state: WatchdogState = 'normal';
  private mediaUploadsPaused = false;
  private degradedMode = false;

  constructor(private readonly deps: MemoryWatchdogDeps) {
    this.intervalMs = deps.intervalMs ?? LIMITS.MEMORY_MB.WATCHDOG_INTERVAL_MS;
    this.warnMb = deps.warnThresholdMb ?? LIMITS.MEMORY_MB.WARN_RSS_MB;
    this.highMb = deps.highThresholdMb ?? LIMITS.MEMORY_MB.HIGH_RSS_MB;
    this.criticalMb = deps.criticalThresholdMb ?? LIMITS.MEMORY_MB.CRITICAL_RSS_MB;
    this.recoverMb = deps.recoverThresholdMb ?? LIMITS.MEMORY_MB.RECOVER_RSS_MB;
    this.lagDegradeMs =
      deps.eventLoopLagDegradeMs ?? LIMITS.MEMORY_V2.EVENT_LOOP_LAG_DEGRADE_MS;
    this.lagRecoverMs =
      deps.eventLoopLagRecoverMs ?? LIMITS.MEMORY_V2.EVENT_LOOP_LAG_RECOVER_MS;
    this.readRssMb = deps.getRssMb ?? defaultGetRssMb;

    if (deps.getEventLoopP99Ms) {
      this.elMonitor = null;
      this.readLagP99Ms = deps.getEventLoopP99Ms;
    } else {
      this.elMonitor = monitorEventLoopDelay({ resolution: 20 });
      this.readLagP99Ms = () => {
        if (!this.elMonitor) return 0;
        const p99Ns = this.elMonitor.percentile(99);
        return Number.isFinite(p99Ns) ? Math.round((p99Ns / 1e6) * 100) / 100 : 0;
      };
    }
  }

  start(): void {
    if (this.timer) return;
    this.elMonitor?.enable();
    this.timer = setInterval(() => {
      this.checkOnce();
    }, this.intervalMs);
    this.timer.unref();
    this.log.info(
      {
        warnMb: this.warnMb,
        highMb: this.highMb,
        criticalMb: this.criticalMb,
        recoverMb: this.recoverMb,
        lagDegradeMs: this.lagDegradeMs,
      },
      'MemoryWatchdogJob started (3-tier shedding + event-loop lag monitor)',
    );
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.elMonitor?.disable();
    this.log.info('MemoryWatchdogJob stopped');
  }

  getState(): WatchdogState {
    return this.state;
  }

  isMediaUploadsPaused(): boolean {
    return this.mediaUploadsPaused;
  }

  isDegradedMode(): boolean {
    return this.degradedMode;
  }

  getEventLoopP99Ms(): number {
    return this.readLagP99Ms();
  }

  checkOnce(): {
    state: WatchdogState;
    rssMb: number;
    mediaUploadsPaused: boolean;
    degradedMode: boolean;
    eventLoopP99Ms: number;
  } {
    const rssMb = this.readRssMb();
    const p99Ms = this.readLagP99Ms();
    this.elMonitor?.reset();

    // Event-loop lag guard (p99 > 80ms -> degraded; < 40ms -> recover)
    if (!this.degradedMode && p99Ms > this.lagDegradeMs) {
      this.degradedMode = true;
      this.deps.onDegradedModeChange?.(true);
      this.log.warn(
        { eventLoopP99Ms: p99Ms, thresholdMs: this.lagDegradeMs },
        'Event-loop p99 exceeded threshold; entering degraded mode',
      );
    } else if (this.degradedMode && p99Ms < this.lagRecoverMs) {
      this.degradedMode = false;
      this.deps.onDegradedModeChange?.(false);
      this.log.info(
        { eventLoopP99Ms: p99Ms, recoverMs: this.lagRecoverMs },
        'Event-loop p99 recovered; exiting degraded mode',
      );
    }

    if (rssMb >= this.criticalMb) {
      this.state = 'critical';
      if (!this.mediaUploadsPaused) {
        this.mediaUploadsPaused = true;
        this.deps.onMediaUploadsPausedChange(true);
      }
      this.deps.flushAllOptionalCaches();
      this.deps.onMemoryCritical?.();
      triggerEmergencyCacheSweep(this.deps.discordClient, this.deps.ownerGuildId);

      if (typeof global.gc === 'function') {
        for (let i = 0; i < 3 && this.readRssMb() >= this.recoverMb; i++) {
          global.gc();
        }
      }

      this.log.error(
        { rssBeforeMb: rssMb, rssAfterMb: this.readRssMb(), criticalMb: this.criticalMb },
        'RSS exceeded critical threshold (Tier 3); paused uploads and shed caches to L0 25%',
      );
    } else if (rssMb >= this.highMb) {
      if (this.state !== 'critical') this.state = 'high';
      this.deps.flushNonEssentialCaches();
      this.deps.onMemoryHigh?.();
      triggerEmergencyCacheSweep(this.deps.discordClient, this.deps.ownerGuildId);
      this.log.warn(
        { rssMb, highMb: this.highMb },
        'RSS exceeded high threshold (Tier 2); shed secondary caches while preserving L0 profileCard',
      );
    } else if (rssMb >= this.warnMb) {
      if (this.state !== 'critical' && this.state !== 'high') this.state = 'warn';
      this.deps.flushNonEssentialCaches();
      this.deps.onMemoryWarn?.();
      triggerEmergencyCacheSweep(this.deps.discordClient, this.deps.ownerGuildId);
      this.log.warn(
        { rssMb, warnMb: this.warnMb },
        'RSS exceeded warn threshold (Tier 1); shed social/guild caches while keeping hotIndex & L0',
      );
    } else if (rssMb < this.recoverMb && (this.state !== 'normal' || this.mediaUploadsPaused)) {
      this.state = 'normal';
      if (this.mediaUploadsPaused) {
        this.mediaUploadsPaused = false;
        this.deps.onMediaUploadsPausedChange(false);
      }
      this.deps.onMemoryRecover?.();
      this.log.info(
        { rssMb, recoverMb: this.recoverMb },
        'RSS recovered below threshold; restored memory caches and resumed normal operation',
      );
    }

    return {
      state: this.state,
      rssMb: this.readRssMb(),
      mediaUploadsPaused: this.mediaUploadsPaused,
      degradedMode: this.degradedMode,
      eventLoopP99Ms: p99Ms,
    };
  }
}
