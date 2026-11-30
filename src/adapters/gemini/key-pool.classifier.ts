import type { GoogleGenAI } from '@google/genai';
import { LIMITS } from '../../config/limits.config.js';
import { ExternalServiceError, SafetyBlockedError } from '../../shared/errors.js';
import { extractHttpStatus } from './retry-circuit.js';

export type KeyHealthStatus =
  | 'HEALTHY'
  | 'TIER1_COOLDOWN'
  | 'TIER2_QUOTA'
  | 'TIER3_QUARANTINED'
  | 'HALF_OPEN'
  | 'PERMANENTLY_DISABLED';

export type CooldownTier = 0 | 1 | 2 | 3;

export interface ClassifiedKeyError {
  readonly tier: CooldownTier;
  readonly reason: string;
  readonly permanent: boolean;
  readonly isDailyQuota: boolean;
  readonly retryAfterMs?: number;
  readonly shouldFailover: boolean;
}

export interface KeyLease {
  readonly keyIndex: number;
  readonly keyLabel: string;
  readonly model: string;
  readonly client: GoogleGenAI;
  readonly isHalfOpenProbe: boolean;
}

export interface ModelBucketState {
  tier1Hits: number;
  tier1WindowStart: number;
  cooldownTier: 0 | 1 | 2;
  cooldownUntil: number;
  lastErrorReason?: string;
  lastTouchedAt: number;
}

export interface KeySlot {
  readonly index: number;
  readonly label: string;
  readonly client: GoogleGenAI;
  status: KeyHealthStatus;
  quarantineUntil: number;
  halfOpenInFlight: boolean;
  consecutiveHardFails: number;
  errorScore: number;
  lastUsedAt: number;
  lastErrorReason?: string;
  readonly modelBuckets: Map<string, ModelBucketState>;
}

export interface GeminiKeyPoolConfig {
  readonly apiKeys: readonly string[];
  readonly maxKeys?: number;
  readonly maxModelsPerKey?: number;
  readonly tier1BaseMs?: number;
  readonly tier1MaxMs?: number;
  readonly tier1EscalateHits?: number;
  readonly tier1WindowMs?: number;
  readonly tier2GenericMs?: number;
  readonly tier3QuarantineMs?: number;
  readonly tier3HardFailThreshold?: number;
  readonly clientFactory?: (apiKey: string) => GoogleGenAI;
  readonly now?: () => number;
  readonly random?: () => number;
}

export interface KeyBucketSnapshot {
  readonly model: string;
  readonly tier: 0 | 1 | 2;
  readonly cooldownRemainingSec: number;
  readonly lastReason?: string;
}

export interface KeyPoolHealthSnapshot {
  readonly totalKeys: number;
  readonly healthyKeys: number;
  readonly tier1CooldownKeys: number;
  readonly tier2QuotaKeys: number;
  readonly tier3QuarantinedKeys: number;
  readonly permanentlyDisabledKeys: number;
  readonly keys: readonly {
    readonly id: string;
    readonly status: KeyHealthStatus;
    readonly errorScore: number;
    readonly quarantineRemainingSec: number;
    readonly lastReason?: string;
    readonly activeModelCooldowns: readonly KeyBucketSnapshot[];
  }[];
}

export class GeminiPoolExhaustedError extends ExternalServiceError {
  public readonly attemptedModels: readonly string[];
  public readonly earliestRetryAt: number | null;
  public readonly retryAfterMs: number | null;
  public readonly lastReason: string;

  constructor(params: {
    attemptedModels: readonly string[];
    earliestRetryAt: number | null;
    now: number;
    lastReason: string;
    cause?: unknown;
  }) {
    const retryAfterMs =
      params.earliestRetryAt !== null && Number.isFinite(params.earliestRetryAt)
        ? Math.max(1_000, params.earliestRetryAt - params.now)
        : null;
    const waitHint =
      retryAfterMs !== null ? ` Try again in ~${Math.ceil(retryAfterMs / 1000)}s.` : '';
    super(
      `All Gemini API keys are currently unavailable for [${params.attemptedModels.join(', ')}].${waitHint}`,
      {
        service: 'gemini-key-pool',
        attemptedModels: params.attemptedModels,
        retryAfterMs,
        lastReason: params.lastReason,
      },
      params.cause,
    );
    this.name = 'GeminiPoolExhaustedError';
    this.attemptedModels = params.attemptedModels;
    this.earliestRetryAt = params.earliestRetryAt;
    this.retryAfterMs = retryAfterMs;
    this.lastReason = params.lastReason;
  }
}

const PERMANENT_TIER3_PATTERNS = [
  'api_key_invalid',
  'api key not valid',
  'api_key_expired',
  'api_key_revoked',
  'reported as leaked',
  'invalid api key',
];

const RECOVERABLE_TIER3_PATTERNS = [
  'billing_disabled',
  'billing not enabled',
  'service_disabled',
  'api_key_service_blocked',
  'api_key_ip_address_blocked',
  'account suspended',
  'permission_denied',
  'unauthenticated',
];

const DAILY_QUOTA_PATTERNS = [
  'perday',
  'per_day',
  'per day',
  'generaterequestsperday',
  'rpd',
  'daily limit',
  'daily quota',
];

const GENERIC_QUOTA_PATTERNS = [
  'quota_exceeded',
  'exceeded your current quota',
  'free_tier_requests',
  'resource_exhausted',
  'quota',
];

export function maskApiKey(apiKey: string, index: number): string {
  const suffix = apiKey.length >= 4 ? apiKey.slice(-4) : '****';
  return `key#${index + 1} (...${suffix})`;
}

export function extractErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === 'object') {
    const obj = err as Record<string, unknown>;
    if (typeof obj.message === 'string') return obj.message;
    const nested = obj.error as Record<string, unknown> | undefined;
    if (nested && typeof nested.message === 'string') return nested.message;
  }
  return String(err ?? '');
}

export function extractRetryAfterMs(err: unknown, now: number): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const obj = err as Record<string, unknown>;
  const headers = (obj.headers ??
    (obj.response as Record<string, unknown> | undefined)?.headers) as
    | Record<string, unknown>
    | { get?: (k: string) => string | null }
    | undefined;

  let rawHeader: string | undefined;
  if (headers) {
    if (typeof (headers as { get?: unknown }).get === 'function') {
      rawHeader =
        (headers as { get: (k: string) => string | null }).get('retry-after') ?? undefined;
    } else {
      const hObj = headers as Record<string, unknown>;
      const val = hObj['retry-after'] ?? hObj['Retry-After'];
      if (typeof val === 'string' || typeof val === 'number') rawHeader = String(val);
    }
  }

  if (rawHeader) {
    const secs = Number(rawHeader);
    if (Number.isFinite(secs) && secs > 0) return secs * 1_000;
    const dateMs = Date.parse(rawHeader);
    if (Number.isFinite(dateMs) && dateMs > now) return dateMs - now;
  }

  const msg = extractErrorMessage(err);
  const match = msg.match(/retry(?:\s+in|\s+after|\s*delay["':\s]+)(\d+(?:\.\d+)?)\s*s/i);
  if (match?.[1]) {
    const secs = Number(match[1]);
    if (Number.isFinite(secs) && secs > 0) return Math.round(secs * 1_000);
  }
  return undefined;
}

/**
 * Classifies Gemini API errors into 3 cooldown tiers (+ Tier 0 non-penalizing client errors).
 */
export function classifyPoolError(err: unknown, now = Date.now()): ClassifiedKeyError {
  if (err instanceof SafetyBlockedError) {
    return {
      tier: 0,
      reason: 'safety_blocked',
      permanent: false,
      isDailyQuota: false,
      shouldFailover: false,
    };
  }

  const msg = extractErrorMessage(err);
  const lower = msg.toLowerCase();
  const status = extractHttpStatus(err);
  const obj = (err && typeof err === 'object' ? err : {}) as Record<string, unknown>;
  const name = typeof obj.name === 'string' ? obj.name : '';
  const code = typeof obj.code === 'string' ? obj.code.toLowerCase() : '';

  if (name === 'AbortError' || code === 'abort_err' || lower.includes('aborted')) {
    return {
      tier: 0,
      reason: 'aborted',
      permanent: false,
      isDailyQuota: false,
      shouldFailover: false,
    };
  }

  // Tier 3: Auth / Invalid / Revoked / Billing / Permission errors (entire key quarantined)
  if (PERMANENT_TIER3_PATTERNS.some((p) => lower.includes(p) || code.includes(p))) {
    return {
      tier: 3,
      reason: 'api_key_invalid',
      permanent: true,
      isDailyQuota: false,
      shouldFailover: true,
    };
  }

  if (
    status === 401 ||
    status === 403 ||
    RECOVERABLE_TIER3_PATTERNS.some((p) => lower.includes(p) || code.includes(p))
  ) {
    return {
      tier: 3,
      reason: status === 401 ? 'unauthenticated' : 'permission_or_billing_denied',
      permanent: false,
      isDailyQuota: false,
      shouldFailover: true,
    };
  }

  // Tier 0: Client payload errors (400/404/422) — do NOT penalize the key
  if (status === 400 || status === 404 || status === 422) {
    return {
      tier: 0,
      reason: `client_error_${status}`,
      permanent: false,
      isDailyQuota: false,
      shouldFailover: false,
    };
  }

  const retryAfterMs = extractRetryAfterMs(err, now);

  // Tier 2: Quota / RPD exhaustion (per key+model)
  if (status === 429 || lower.includes('resource_exhausted') || lower.includes('429')) {
    const isDaily = DAILY_QUOTA_PATTERNS.some((p) => lower.includes(p));
    const isQuota =
      isDaily ||
      GENERIC_QUOTA_PATTERNS.some((p) => lower.includes(p)) ||
      (retryAfterMs !== undefined && retryAfterMs > LIMITS.KEY_POOL.TIER1_MAX_RETRY_AFTER_MS);

    if (isQuota) {
      return {
        tier: 2,
        reason: isDaily ? 'daily_rpd_exhausted' : 'quota_exhausted',
        permanent: false,
        isDailyQuota: isDaily,
        retryAfterMs,
        shouldFailover: true,
      };
    }

    return {
      tier: 1,
      reason: 'rate_limit_burst',
      permanent: false,
      isDailyQuota: false,
      retryAfterMs,
      shouldFailover: true,
    };
  }

  // Tier 1: Transient 5xx / timeout / network errors
  if (
    status === 408 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    code.includes('timeout') ||
    code.includes('econnreset') ||
    code.includes('und_err') ||
    lower.includes('unavailable') ||
    lower.includes('deadline_exceeded') ||
    lower.includes('timeout') ||
    lower.includes('fetch failed')
  ) {
    return {
      tier: 1,
      reason: status ? `http_${status}` : 'transient_network',
      permanent: false,
      isDailyQuota: false,
      retryAfterMs,
      shouldFailover: true,
    };
  }

  // Unknown server-side error -> treat conservatively as Tier 1 so failover can still recover
  return {
    tier: 1,
    reason: 'unknown_upstream_error',
    permanent: false,
    isDailyQuota: false,
    retryAfterMs,
    shouldFailover: true,
  };
}

/**
 * Modular 3-Tier Multi-Gemini API Key Pool:
 * - Tier 1: Transient/RPM soft exponential backoff (15s -> 30s -> 60s ±20% jitter, honors Retry-After)
 * - Tier 2: Quota/RPD long cooldown (30m or next 00:00 Pacific + jitter) + Tier 1->2 escalation
 * - Tier 3: Auth/Billing quarantine (6h + Half-Open single-probe recovery; permanent on invalid key)
 * - 2D Failover: exhausts healthy keys on model M before stepping down to model M+1.
 */
