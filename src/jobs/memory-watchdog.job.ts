import type { Client } from 'discord.js';
import { LIMITS } from '../config/limits.config.js';
import { logger } from '../shared/logger.js';
import { triggerEmergencyCacheSweep } from '../transport/discord/client.factory.js';

export type WatchdogState = 'normal' | 'warn' | 'critical';

export interface MemoryWatchdogDeps {
  discordClient: Client;
  ownerGuildId: string;
  flushNonEssentialCaches: () => void;
  flushAllOptionalCaches: () => void;
  onMediaUploadsPausedChange: (paused: boolean) => void;
  onMemoryWarn?: () => void;
  onMemoryCritical?: () => void;
  onMemoryRecover?: () => void;
  intervalMs?: number;
  warnThresholdMb?: number;
  criticalThresholdMb?: number;
  recoverThresholdMb?: number;
  getRssMb?: () => number;
}

const BYTES_PER_MB = 1024 * 1024;
const defaultGetRssMb = (): number =>
  Math.round((process.memoryUsage().rss / BYTES_PER_MB) * 100) / 100;

export class MemoryWatchdogJob {
  private readonly log = logger.child({ module: 'memory-watchdog-job' });
  private readonly intervalMs: number;
  private readonly warnMb: number;
  private readonly criticalMb: number;
  private readonly recoverMb: number;
  private readonly readRssMb: () => number;

  private timer: NodeJS.Timeout | null = null;
  private state: WatchdogState = 'normal';
  private mediaUploadsPaused = false;

  constructor(private readonly deps: MemoryWatchdogDeps) {
    this.intervalMs = deps.intervalMs ?? LIMITS.MEMORY_MB.WATCHDOG_INTERVAL_MS;
    this.warnMb = deps.warnThresholdMb ?? LIMITS.MEMORY_MB.WARN_RSS_MB;
    this.criticalMb = deps.criticalThresholdMb ?? LIMITS.MEMORY_MB.CRITICAL_RSS_MB;
    this.recoverMb = deps.recoverThresholdMb ?? LIMITS.MEMORY_MB.RECOVER_RSS_MB;
    this.readRssMb = deps.getRssMb ?? defaultGetRssMb;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.checkOnce();
    }, this.intervalMs);
    this.timer.unref();
    this.log.info(
      { warnMb: this.warnMb, criticalMb: this.criticalMb, recoverMb: this.recoverMb },
      'MemoryWatchdogJob started',
    );
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      this.log.info('MemoryWatchdogJob stopped');
    }
  }

  getState(): WatchdogState {
    return this.state;
  }

  isMediaUploadsPaused(): boolean {
    return this.mediaUploadsPaused;
  }

  checkOnce(): { state: WatchdogState; rssMb: number; mediaUploadsPaused: boolean } {
    const rssMb = this.readRssMb();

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
        'RSS exceeded critical threshold; paused media uploads and cleared memory caches',
      );
    } else if (rssMb >= this.warnMb) {
      if (this.state !== 'critical') this.state = 'warn';
      this.deps.flushNonEssentialCaches();
      this.deps.onMemoryWarn?.();
      triggerEmergencyCacheSweep(this.deps.discordClient, this.deps.ownerGuildId);
      this.log.warn(
        { rssMb, warnMb: this.warnMb },
        'RSS exceeded warn threshold; shrunk memory caches and flushed non-essential caches',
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
    };
  }
}
