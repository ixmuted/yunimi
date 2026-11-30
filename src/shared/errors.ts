import { SAFETY_ERROR_CODES } from '../config/safety.config.js';

export interface YunimiErrorOptions {
  code: string;
  statusCode?: number;
  isOperational?: boolean;
  userMessage?: string;
  details?: Record<string, unknown>;
  cause?: unknown;
}

export class YunimiError extends Error {
  public readonly code: string;
  public readonly statusCode: number;
  public readonly isOperational: boolean;
  public readonly userMessage: string;
  public readonly details?: Record<string, unknown>;

  constructor(message: string, options: YunimiErrorOptions) {
    super(message, { cause: options.cause });
    this.name = new.target.name;
    this.code = options.code;
    this.statusCode = options.statusCode ?? 500;
    this.isOperational = options.isOperational ?? true;
    this.userMessage =
      options.userMessage ?? 'Something went wrong while processing that request.';
    this.details = options.details;
  }
}

export class QuotaExceededError extends YunimiError {
  public readonly scope: 'user' | 'guild';
  public readonly limit: number;
  public readonly used: number;
  public readonly resetInText: string;

  constructor(params: {
    scope: 'user' | 'guild';
    limit: number;
    used: number;
    resetInText: string;
  }) {
    const label = params.scope === 'user' ? 'Your' : 'This server’s';
    super(
      `${params.scope} daily quota exceeded (${params.used}/${params.limit})`,
      {
        code: 'QUOTA_EXCEEDED',
        statusCode: 429,
        userMessage: `${label} daily limit of ${params.limit.toLocaleString('en-US')} messages has been reached. Resets at 00:00 UTC (in ${params.resetInText}).`,
        details: { ...params },
      },
    );
    this.scope = params.scope;
    this.limit = params.limit;
    this.used = params.used;
    this.resetInText = params.resetInText;
  }
}

export class RateLimitError extends YunimiError {
  public readonly scope: 'user' | 'guild' | 'global';
  public readonly retryAfterMs: number;

  constructor(params: {
    scope: 'user' | 'guild' | 'global';
    retryAfterMs: number;
  }) {
    const seconds = Math.max(1, Math.ceil(params.retryAfterMs / 1000));
    super(`Rate limit exceeded for ${params.scope}`, {
      code: 'RATE_LIMITED',
      statusCode: 429,
      userMessage: `Slow down a bit — try again in ${seconds}s.`,
      details: { ...params },
    });
    this.scope = params.scope;
    this.retryAfterMs = params.retryAfterMs;
  }
}

export class SafetyBlockedError extends YunimiError {
  public readonly safetyCode: string;

  constructor(safetyCode: string, message?: string, cause?: unknown) {
    super(message ?? `Request blocked by safety filter (${safetyCode})`, {
      code: 'SAFETY_BLOCKED',
      statusCode: 400,
      userMessage: "I can't help with that request.",
      details: { safetyCode },
      cause,
    });
    this.safetyCode = safetyCode;
  }
}

export class MediaLimitError extends YunimiError {
  constructor(userMessage: string, details?: Record<string, unknown>) {
    super(userMessage, {
      code: 'MEDIA_LIMIT',
      statusCode: 400,
      userMessage,
      details,
    });
  }
}

export class BudgetExceededError extends YunimiError {
  constructor(message = 'Monthly API budget limit has been reached.') {
    super(message, {
      code: 'BUDGET_EXCEEDED',
      statusCode: 503,
      userMessage:
        'Yunimi is temporarily paused because the monthly usage budget was reached.',
    });
  }
}

export class ExternalServiceError extends YunimiError {
  constructor(
    message: string,
    details?: Record<string, unknown>,
    cause?: unknown,
  ) {
    super(message, {
      code: 'EXTERNAL_SERVICE_ERROR',
      statusCode: 502,
      userMessage: "I'm a bit busy right now — try again in a moment.",
      details,
      cause,
    });
  }
}

export class ValidationError extends YunimiError {
  constructor(userMessage: string, details?: Record<string, unknown>) {
    super(userMessage, {
      code: 'VALIDATION_ERROR',
      statusCode: 400,
      userMessage,
      details,
    });
  }
}

export function isSafetyError(err: unknown): boolean {
  if (err instanceof SafetyBlockedError) return true;
  if (!err || typeof err !== 'object') return false;
  const record = err as Record<string, unknown>;
  const code = typeof record['code'] === 'string' ? record['code'].toLowerCase() : '';
  return SAFETY_ERROR_CODES.has(code);
}

/**
 * Maps any internal error into a simple, non-confidential user-facing message.
 * Never leaks stack traces, API keys, model IDs, database URIs, or raw SDK errors.
 */
export function toSafeUserError(
  err: unknown,
  fallback = 'Something went wrong on my end — try again in a moment.',
): string {
  if (err instanceof YunimiError) {
    return err.userMessage;
  }
  if (isSafetyError(err)) {
    return "I can't help with that request.";
  }
  if (err && typeof err === 'object') {
    const name = 'name' in err ? String((err as { name?: unknown }).name ?? '') : '';
    if (name === 'GeminiPoolExhaustedError') {
      return "I'm a bit busy right now — try again in a moment.";
    }
  }
  return fallback;
}
