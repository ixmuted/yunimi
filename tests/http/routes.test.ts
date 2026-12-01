import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import type { Client } from 'discord.js';
import { healthRoute, type HealthStatsSnapshot } from '../../src/http/routes/health.route.js';
import { legalRoute } from '../../src/http/routes/legal.route.js';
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

describe('HTTP legal routes (/privacy, /terms, /tos)', () => {
  it('serves CSP-nonced Privacy Policy HTML at /privacy with no inline event handlers', async () => {
    const app = Fastify();
    await app.register(legalRoute);

    const res = await app.inject({ method: 'GET', url: '/privacy' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    const csp = String(res.headers['content-security-policy'] ?? '');
    expect(csp).toContain("script-src 'nonce-");
    expect(csp).toContain("style-src 'nonce-");

    const html = res.body;
    expect(html).toContain('Privacy Policy - Yunimi');
    expect(html).not.toContain('theme-toggle');
    expect(html).toContain('-webkit-tap-highlight-color: transparent');
    expect(html).toContain('data-reveal');
    expect(html).toContain('Minimal Fast Mode by default');
    expect(html).toContain('Privacy Lattice');
    expect(html).not.toMatch(/\sonclick=/i);
    await app.close();
  });

  it('serves Terms of Service HTML at /terms and redirects /tos -> /terms', async () => {
    const app = Fastify();
    await app.register(legalRoute);

    const termsRes = await app.inject({ method: 'GET', url: '/terms' });
    expect(termsRes.statusCode).toBe(200);
    expect(termsRes.body).toContain('Terms of Service - Yunimi');
    expect(termsRes.body).toContain('Server Override');

    const logoRes = await app.inject({ method: 'GET', url: '/logo.svg' });
    expect(logoRes.statusCode).toBe(200);
    expect(logoRes.headers['content-type']).toContain('image/svg+xml');
    expect(logoRes.body).toContain('<svg');

    const rootRes = await app.inject({ method: 'GET', url: '/' });
    expect(rootRes.statusCode).toBe(302);
    expect(rootRes.headers.location).toBe('/help');

    const helpRes = await app.inject({ method: 'GET', url: '/help' });
    expect(helpRes.statusCode).toBe(200);
    expect(helpRes.body).toContain('Help Center - Yunimi');
    expect(helpRes.body).toContain('doc-hero-svg');
    expect(helpRes.body).toContain('helpSearchInput');
    expect(helpRes.body).toContain('https://discord.com/oauth2/authorize?client_id=1576690932609192048');
    expect(helpRes.body).not.toMatch(/\sonclick=/i);

    const tosRes = await app.inject({ method: 'GET', url: '/tos' });
    expect(tosRes.statusCode).toBe(301);
    expect(tosRes.headers.location).toBe('/terms');
    await app.close();
  });
});
