import type { Client } from 'discord.js';
import type { FastifyPluginAsync } from 'fastify';
import type { KeyPoolHealthSnapshot } from '../../adapters/gemini/key-pool.js';
import type { MemoryMetricsSnapshot } from '../../core/memory/memory-metrics.js';
import type { WatchdogState } from '../../jobs/memory-watchdog.job.js';

export interface HealthStatsSnapshot {
  queues: {
    activeUserQueues: number;
    queuedMessages: number;
    activeTypingTimers: number;
    memoryIngestQueued?: number;
  };
  caches: {
    rateLimiterBuckets: number;
    settingsCache: number;
    quotaCache: number;
    filesUriCache: number;
    hotIdempotency: number;
    memoryV2Bytes?: number;
    toolRateLimitEntries?: number;
    lastBotMessages?: number;
  };
  watchdog: {
    state: WatchdogState;
    mediaUploadsPaused: boolean;
    degradedMode?: boolean;
    eventLoopP99Ms?: number;
  };
  keyPool?: KeyPoolHealthSnapshot;
  memoryMetrics?: MemoryMetricsSnapshot;
}

export interface HealthRouteOptions {
  discordClient: Client;
  mongo: {
    isHealthy(): boolean;
    ping(): Promise<boolean>;
  };
  getStats: () => HealthStatsSnapshot;
  startedAt: number;
}

const BYTES_PER_MB = 1024 * 1024;
const toMb = (b: number): number => Math.round((b / BYTES_PER_MB) * 100) / 100;

export const healthRoute: FastifyPluginAsync<HealthRouteOptions> = async (app, opts) => {
  app.get('/health', async (_request, reply) => {
    const gatewayReady = opts.discordClient.isReady();
    const mongoConnected = opts.mongo.isHealthy();
    const mongoPingOk = mongoConnected ? await opts.mongo.ping().catch(() => false) : false;

    const mem = process.memoryUsage();
    const stats = opts.getStats();

    const status = !gatewayReady
      ? 'unhealthy'
      : !mongoPingOk || stats.watchdog.state === 'critical'
        ? 'degraded'
        : 'ok';

    return reply.code(status === 'unhealthy' ? 503 : 200).send({
      status,
      timestamp: new Date().toISOString(),
      uptimeSec: Math.floor((Date.now() - opts.startedAt) / 1000),
      gateway: {
        ready: gatewayReady,
        wsStatus: opts.discordClient.ws.status,
        pingMs: Number.isFinite(opts.discordClient.ws.ping)
          ? Math.round(opts.discordClient.ws.ping)
          : null,
        guilds: opts.discordClient.guilds.cache.size,
      },
      mongo: { healthy: mongoPingOk },
      memory: {
        rssMb: toMb(mem.rss),
        heapUsedMb: toMb(mem.heapUsed),
        heapTotalMb: toMb(mem.heapTotal),
        externalMb: toMb(mem.external),
      },
      queues: stats.queues,
      caches: stats.caches,
      watchdog: stats.watchdog,
      keyPool: stats.keyPool,
      memoryMetrics: stats.memoryMetrics,
    });
  });
};
