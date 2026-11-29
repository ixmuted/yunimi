import { sleep } from '../../shared/async.helpers.js';
import { ExternalServiceError, SafetyBlockedError } from '../../shared/errors.js';
import { logger } from '../../shared/logger.js';

export interface RetryCircuitOptions {
  readonly name: string;
  readonly maxRetries?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly failureThreshold?: number;
  readonly cooldownMs?: number;
}

type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const RETRYABLE_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
]);

export function extractHttpStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const err = error as Record<string, unknown>;
  for (const key of ['status', 'statusCode', 'httpStatus']) {
    if (typeof err[key] === 'number' && Number.isFinite(err[key])) {
      return err[key] as number;
    }
  }
  const resp = err['response'] as Record<string, unknown> | undefined;
  if (resp && typeof resp['status'] === 'number') return resp['status'];
  return undefined;
}

export function extractErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const err = error as Record<string, unknown>;
  if (typeof err['code'] === 'string') return err['code'];
  const cause = err['cause'] as Record<string, unknown> | undefined;
  if (cause && typeof cause['code'] === 'string') return cause['code'];
  return undefined;
}

export function isRetryableError(error: unknown): boolean {
  if (error instanceof SafetyBlockedError) return false;
  const status = extractHttpStatus(error);
  if (status !== undefined) return RETRYABLE_HTTP_STATUSES.has(status);
  const code = extractErrorCode(error);
  if (code && RETRYABLE_CODES.has(code)) return true;

  if (error instanceof Error) {
    const msg = error.message.toLowerCase();
    return (
      msg.includes('429') ||
      msg.includes('503') ||
      msg.includes('resource_exhausted') ||
      msg.includes('unavailable') ||
      msg.includes('fetch failed') ||
      msg.includes('timeout')
    );
  }
  return false;
}

export class GeminiRetryCircuit {
  private readonly name: string;
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;

  private state: CircuitState = 'CLOSED';
  private consecutiveFailures = 0;
  private openedAt = 0;
  private halfOpenProbeInFlight = false;

  constructor(options: RetryCircuitOptions) {
    this.name = options.name;
    this.maxRetries = options.maxRetries ?? 3;
    this.baseDelayMs = options.baseDelayMs ?? 500;
    this.maxDelayMs = options.maxDelayMs ?? 10_000;
    this.failureThreshold = options.failureThreshold ?? 5;
    this.cooldownMs = options.cooldownMs ?? 30_000;
  }

  public getState(): CircuitState {
    if (this.state === 'OPEN' && Date.now() - this.openedAt >= this.cooldownMs) {
      return 'HALF_OPEN';
    }
    return this.state;
  }

  public recordSuccess(): void {
    this.state = 'CLOSED';
    this.consecutiveFailures = 0;
    this.openedAt = 0;
    this.halfOpenProbeInFlight = false;
  }

  public recordFailure(error: unknown): void {
    if (!isRetryableError(error)) {
      if (this.state === 'HALF_OPEN') this.halfOpenProbeInFlight = false;
      return;
    }

    this.consecutiveFailures += 1;
    if (this.state === 'HALF_OPEN' || this.consecutiveFailures >= this.failureThreshold) {
      this.state = 'OPEN';
      this.openedAt = Date.now();
      this.halfOpenProbeInFlight = false;
      logger.warn(
        { circuit: this.name, consecutiveFailures: this.consecutiveFailures },
        'Gemini circuit breaker opened',
      );
    }
  }

  public assertCanExecute(): void {
    const current = this.getState();
    if (current === 'OPEN') {
      const remainingMs = Math.max(0, this.cooldownMs - (Date.now() - this.openedAt));
      throw new ExternalServiceError(
        `Gemini circuit (${this.name}) is open; retry after ${Math.ceil(remainingMs / 1000)}s.`,
        { service: 'gemini', circuit: this.name, retryAfterMs: remainingMs },
      );
    }
    if (current === 'HALF_OPEN') {
      if (this.halfOpenProbeInFlight) {
        throw new ExternalServiceError(`Gemini circuit (${this.name}) recovery probe in flight.`, {
          service: 'gemini',
          circuit: this.name,
        });
      }
      this.state = 'HALF_OPEN';
      this.halfOpenProbeInFlight = true;
    }
  }

  public async execute<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    this.assertCanExecute();

    let attempt = 0;
    while (true) {
      if (signal?.aborted) {
        if (this.state === 'HALF_OPEN') this.halfOpenProbeInFlight = false;
        throw new ExternalServiceError(`Gemini operation (${this.name}) aborted.`, {
          service: 'gemini',
          aborted: true,
        });
      }

      try {
        const result = await operation();
        this.recordSuccess();
        return result;
      } catch (error) {
        if (error instanceof SafetyBlockedError) {
          if (this.state === 'HALF_OPEN') this.halfOpenProbeInFlight = false;
          throw error;
        }

        if (!isRetryableError(error) || attempt >= this.maxRetries) {
          this.recordFailure(error);
          throw error;
        }

        const expDelay = Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** attempt);
        const jitter = Math.floor(Math.random() * Math.max(100, expDelay * 0.5));
        attempt += 1;

        logger.warn(
          { circuit: this.name, attempt, waitMs: expDelay + jitter, status: extractHttpStatus(error) },
          'Retrying transient Gemini API error',
        );
        await sleep(expDelay + jitter);
      }
    }
  }
}
