import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import type { Client } from 'discord.js';
import { healthRoute, type HealthStatsSnapshot } from '../../src/http/routes/health.route.js';
import { memoryMetrics } from '../../src/core/memory/memory-metrics.js';

function makeBaseStats(overrides: Partial<HealthStatsSnapshot> = {}): HealthStatsSnapshot {
  return {
    queues: { activeUserQueues: 1, queuedMessages: 2, activeTypingTimers: 0, memoryIngestQueued: 0 },
    caches: {
      rateLimiterBuckets: 5,
      settingsCache: 10,
      quotaCache: 10,
      filesUriCache: 0,
      hotIdempotency: 4,
      memoryV2Bytes: 1024,
      toolRateLimitEntries: 2,
      lastBotMessages: 1,
    },
    watchdog: { state: 'normal', mediaUploadsPaused: false, degradedMode: false, eventLoopP99Ms: 4.2 },
    memoryMetrics: memoryMetrics.snapshot(),
    ...overrides,
  };
}

function makeDiscordMock(ready: boolean): Client {
  return {
    isReady: () => ready,
    ws: { status: ready ? 0 : 5, ping: 42 },
    guilds: { cache: { size: 3 } },
  } as unknown as Client;
}

describe('HTTP /health route', () => {
  it('returns 200 ok with gateway, mongo, memory, caches, and memoryMetrics', async () => {
    const app = Fastify();
    await app.register(healthRoute, {
      discordClient: makeDiscordMock(true),
      mongo: { isHealthy: () => true, ping: async () => true },
      getStats: () => makeBaseStats(),
      startedAt: Date.now() - 5_000,
    });

    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe('ok');
    expect(body.gateway.ready).toBe(true);
    expect(body.mongo.healthy).toBe(true);
    expect(body.memoryMetrics).toBeDefined();
    await app.close();
  });

  it('returns 503 unhealthy when Discord gateway is not ready', async () => {
    const app = Fastify();
    await app.register(healthRoute, {
      discordClient: makeDiscordMock(false),
      mongo: { isHealthy: () => true, ping: async () => true },
      getStats: () => makeBaseStats(),
      startedAt: Date.now(),
    });

    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(503);
    expect(res.json().status).toBe('unhealthy');
    await app.close();
  });

  it('returns 200 degraded when Mongo ping fails or watchdog is critical', async () => {
    const app = Fastify();
    await app.register(healthRoute, {
      discordClient: makeDiscordMock(true),
      mongo: { isHealthy: () => true, ping: async () => false },
      getStats: () =>
        makeBaseStats({
          watchdog: { state: 'critical', mediaUploadsPaused: true, degradedMode: true, eventLoopP99Ms: 95 },
        }),
      startedAt: Date.now(),
    });

    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('degraded');
    await app.close();
  });
});
