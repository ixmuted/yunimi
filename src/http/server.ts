import Fastify, { type FastifyInstance } from 'fastify';
import { logger } from '../shared/logger.js';
import {
  geminiWebhookRoute,
  type GeminiWebhookRouteOptions,
} from './routes/gemini-webhook.route.js';
import { healthRoute, type HealthRouteOptions } from './routes/health.route.js';
import { legalRoute } from './routes/legal.route.js';

export interface HttpServerConfig {
  host?: string;
  port: number;
  health: HealthRouteOptions;
  webhook: GeminiWebhookRouteOptions;
}

export interface HttpServerHandle {
  readonly app: FastifyInstance;
  start(): Promise<string>;
  stop(): Promise<void>;
}

export function createHttpServer(config: HttpServerConfig): HttpServerHandle {
  const log = logger.child({ module: 'http-server' });
  const host = config.host ?? '0.0.0.0';

  const app = Fastify({
    logger: false,
    trustProxy: true,
    bodyLimit: 1024 * 1024,
    keepAliveTimeout: 5_000,
    requestTimeout: 15_000,
  });

  app.setErrorHandler((err, request, reply) => {
    log.error({ err, method: request.method, url: request.url }, 'Unhandled HTTP error');
    if (!reply.sent) {
      void reply.code(500).send({ error: 'Internal Server Error' });
    }
  });

  void app.register(healthRoute, config.health);
  void app.register(legalRoute);
  void app.register(geminiWebhookRoute, config.webhook);

  return {
    app,
    async start(): Promise<string> {
      const address = await app.listen({ host, port: config.port });
      log.info({ host, port: config.port, address }, 'Fastify HTTP server listening');
      return address;
    },
    async stop(): Promise<void> {
      await app.close();
      log.info('Fastify HTTP server stopped');
    },
  };
}
