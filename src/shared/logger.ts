import pino, { type Logger, type LoggerOptions } from 'pino';

export type AppLogger = Logger;

const REDACT_PATHS = [
  'DISCORD_TOKEN',
  'GEMINI_API_KEY',
  'MONGO_URI',
  'GEMINI_WEBHOOK_SECRET',
  'token',
  'apiKey',
  'authorization',
  'headers.authorization',
  'req.headers.authorization',
];

export function createLogger(level?: string): AppLogger {
  const resolvedLevel = level ?? process.env['LOG_LEVEL'] ?? 'info';

  const options: LoggerOptions = {
    level: resolvedLevel,
    base: { service: 'yunimi' },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: REDACT_PATHS,
      censor: '[REDACTED]',
    },
    formatters: {
      level(label) {
        return { level: label };
      },
    },
  };

  return pino(options);
}

export const logger: AppLogger = createLogger();

export function createChildLogger(
  bindings: Record<string, unknown>,
  parent: AppLogger = logger,
): AppLogger {
  return parent.child(bindings);
}
