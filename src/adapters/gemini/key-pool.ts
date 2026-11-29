import { GoogleGenAI } from '@google/genai';
import { LIMITS } from '../../config/limits.config.js';
import { ExternalServiceError, SafetyBlockedError } from '../../shared/errors.js';
import { logger } from '../../shared/logger.js';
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

interface ModelBucketState {
  tier1Hits: number;
  tier1WindowStart: number;
  cooldownTier: 0 | 1 | 2;
  cooldownUntil: number;
  lastErrorReason?: string;
  lastTouchedAt: number;
}

interface KeySlot {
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

function maskApiKey(apiKey: string, index: number): string {
  const suffix = apiKey.length >= 4 ? apiKey.slice(-4) : '****';
  return `key#${index + 1} (...${suffix})`;
}

function extractErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === 'object') {
    const obj = err as Record<string, unknown>;
    if (typeof obj['message'] === 'string') return obj['message'];
    const nested = obj['error'] as Record<string, unknown> | undefined;
    if (nested && typeof nested['message'] === 'string') return nested['message'];
  }
  return String(err ?? '');
}

function extractRetryAfterMs(err: unknown, now: number): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const obj = err as Record<string, unknown>;
  const headers = (obj['headers'] ??
    (obj['response'] as Record<string, unknown> | undefined)?.['headers']) as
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
  const name = typeof obj['name'] === 'string' ? obj['name'] : '';
  const code = typeof obj['code'] === 'string' ? obj['code'].toLowerCase() : '';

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
export class GeminiKeyPool {
  private readonly slots: KeySlot[];
  private readonly maxModelsPerKey: number;
  private readonly tier1BaseMs: number;
  private readonly tier1MaxMs: number;
  private readonly tier1EscalateHits: number;
  private readonly tier1WindowMs: number;
  private readonly tier2GenericMs: number;
  private readonly tier3QuarantineMs: number;
  private readonly tier3HardFailThreshold: number;
  private readonly now: () => number;
  private readonly random: () => number;

  constructor(config: GeminiKeyPoolConfig) {
    const maxKeys = config.maxKeys ?? LIMITS.KEY_POOL.MAX_KEYS;
    const deduped = Array.from(
      new Set(config.apiKeys.map((k) => k.trim()).filter(Boolean)),
    ).slice(0, maxKeys);

    if (deduped.length === 0) {
      throw new Error('GeminiKeyPool requires at least one non-empty API key.');
    }

    const factory =
      config.clientFactory ??
      ((apiKey: string) => new GoogleGenAI({ apiKey, apiVersion: 'v1beta' }));

    this.maxModelsPerKey = config.maxModelsPerKey ?? LIMITS.KEY_POOL.MAX_MODELS_PER_KEY;
    this.tier1BaseMs = config.tier1BaseMs ?? LIMITS.KEY_POOL.TIER1_BASE_MS;
    this.tier1MaxMs = config.tier1MaxMs ?? LIMITS.KEY_POOL.TIER1_MAX_MS;
    this.tier1EscalateHits = config.tier1EscalateHits ?? LIMITS.KEY_POOL.TIER1_ESCALATE_HITS;
    this.tier1WindowMs = config.tier1WindowMs ?? LIMITS.KEY_POOL.TIER1_WINDOW_MS;
    this.tier2GenericMs = config.tier2GenericMs ?? LIMITS.KEY_POOL.TIER2_GENERIC_MS;
    this.tier3QuarantineMs = config.tier3QuarantineMs ?? LIMITS.KEY_POOL.TIER3_QUARANTINE_MS;
    this.tier3HardFailThreshold =
      config.tier3HardFailThreshold ?? LIMITS.KEY_POOL.TIER3_HARD_FAIL_THRESHOLD;
    this.now = config.now ?? (() => Date.now());
    this.random = config.random ?? (() => Math.random());

    this.slots = deduped.map((apiKey, index) => ({
      index,
      label: maskApiKey(apiKey, index),
      client: factory(apiKey),
      status: 'HEALTHY',
      quarantineUntil: 0,
      halfOpenInFlight: false,
      consecutiveHardFails: 0,
      errorScore: 0,
      lastUsedAt: 0,
      modelBuckets: new Map(),
    }));
  }

  get size(): number {
    return this.slots.length;
  }

  /** Returns the primary client (for non-failover utility calls like Files API). */
  getPrimaryClient(): GoogleGenAI {
    const healthy = this.slots.find((s) => s.status === 'HEALTHY');
    return (healthy ?? this.slots[0]!).client;
  }

  /**
   * Acquires the best available key lease for `model`, skipping already-tried keys.
   * Synchronously claims Half-Open single-probe lock before any `await`.
   */
  acquire(model: string, excludeKeyIndices?: ReadonlySet<number>): KeyLease | null {
    const now = this.now();
    const candidates: Array<{ slot: KeySlot; isHalfOpen: boolean }> = [];

    for (const slot of this.slots) {
      if (excludeKeyIndices?.has(slot.index)) continue;
      if (slot.status === 'PERMANENTLY_DISABLED') continue;

      if (slot.status === 'TIER3_QUARANTINED') {
        if (now >= slot.quarantineUntil && !slot.halfOpenInFlight) {
          candidates.push({ slot, isHalfOpen: true });
        }
        continue;
      }

      if (slot.status === 'HALF_OPEN') {
        // Already has an active probe in flight
        continue;
      }

      const bucket = slot.modelBuckets.get(model);
      if (bucket && bucket.cooldownTier > 0 && now < bucket.cooldownUntil) {
        continue;
      }

      candidates.push({ slot, isHalfOpen: false });
    }

    if (candidates.length === 0) return null;

    // Prefer HEALTHY keys over HALF_OPEN probes; then lowest errorScore; then least-recently-used
    candidates.sort((a, b) => {
      if (a.isHalfOpen !== b.isHalfOpen) return a.isHalfOpen ? 1 : -1;
      if (a.slot.errorScore !== b.slot.errorScore) return a.slot.errorScore - b.slot.errorScore;
      return a.slot.lastUsedAt - b.slot.lastUsedAt;
    });

    const chosen = candidates[0]!;
    chosen.slot.lastUsedAt = now;

    if (chosen.isHalfOpen) {
      chosen.slot.status = 'HALF_OPEN';
      chosen.slot.halfOpenInFlight = true;
    }

    return {
      keyIndex: chosen.slot.index,
      keyLabel: chosen.slot.label,
      model,
      client: chosen.slot.client,
      isHalfOpenProbe: chosen.isHalfOpen,
    };
  }

  /** Marks a lease successful: resets Half-Open probe, clears model bucket cooldown, decays errorScore. */
  reportSuccess(lease: KeyLease): void {
    const slot = this.slots[lease.keyIndex];
    if (!slot) return;
    const now = this.now();

    if (lease.isHalfOpenProbe || slot.status === 'HALF_OPEN') {
      slot.status = 'HEALTHY';
      slot.halfOpenInFlight = false;
      slot.quarantineUntil = 0;
      logger.info({ key: slot.label, model: lease.model }, 'Half-open key probe succeeded; key restored');
    }

    slot.consecutiveHardFails = 0;
    slot.errorScore = Math.max(0, slot.errorScore - 1);
    slot.lastErrorReason = undefined;

    const bucket = slot.modelBuckets.get(lease.model);
    if (bucket) {
      bucket.tier1Hits = 0;
      bucket.cooldownTier = 0;
      bucket.cooldownUntil = 0;
      bucket.lastErrorReason = undefined;
      bucket.lastTouchedAt = now;
    }
  }

  /** Releases a Half-Open probe without penalizing (used on Tier-0 errors or caller abort). */
  releaseWithoutPenalty(lease: KeyLease): void {
    const slot = this.slots[lease.keyIndex];
    if (!slot) return;
    if (lease.isHalfOpenProbe && slot.status === 'HALF_OPEN') {
      slot.status = 'TIER3_QUARANTINED';
      slot.halfOpenInFlight = false;
    }
  }

  /** Records a failure on a lease and applies the 3-tier cooldown state machine. */
  reportFailure(lease: KeyLease, error: unknown): ClassifiedKeyError {
    const now = this.now();
    const classified = classifyPoolError(error, now);
    const slot = this.slots[lease.keyIndex];
    if (!slot) return classified;

    if (classified.tier === 0) {
      this.releaseWithoutPenalty(lease);
      return classified;
    }

    slot.errorScore = Math.min(100, slot.errorScore + classified.tier * 2);
    slot.lastErrorReason = classified.reason;

    // Half-open probe failure immediately re-quarantines
    if (lease.isHalfOpenProbe) {
      slot.halfOpenInFlight = false;
      if (classified.permanent) {
        slot.status = 'PERMANENTLY_DISABLED';
        slot.quarantineUntil = Number.POSITIVE_INFINITY;
      } else {
        slot.status = 'TIER3_QUARANTINED';
        slot.quarantineUntil = now + this.tier3QuarantineMs;
      }
      logger.warn(
        { key: slot.label, model: lease.model, reason: classified.reason, permanent: classified.permanent },
        'Half-open key probe failed; key re-quarantined',
      );
      return classified;
    }

    // Tier 3: Hard Quarantine (key-wide)
    if (classified.tier === 3) {
      slot.consecutiveHardFails += 1;
      slot.halfOpenInFlight = false;
      if (classified.permanent) {
        slot.status = 'PERMANENTLY_DISABLED';
        slot.quarantineUntil = Number.POSITIVE_INFINITY;
      } else {
        slot.status = 'TIER3_QUARANTINED';
        slot.quarantineUntil = now + this.tier3QuarantineMs;
      }
      logger.error(
        {
          key: slot.label,
          tier: 3,
          reason: classified.reason,
          permanent: classified.permanent,
          quarantineMs: classified.permanent ? null : this.tier3QuarantineMs,
        },
        'Gemini API key quarantined (Tier 3)',
      );
      return classified;
    }

    const bucket = this.getOrCreateBucket(slot, lease.model, now);

    // Tier 2: Quota / RPD Cooldown (per key+model)
    if (classified.tier === 2) {
      const durationMs = classified.isDailyQuota
        ? this.msUntilNextPacificMidnight(now)
        : this.applyJitter(classified.retryAfterMs ?? this.tier2GenericMs, 0.05);

      bucket.cooldownTier = 2;
      bucket.cooldownUntil = now + durationMs;
      bucket.lastErrorReason = classified.reason;
      bucket.lastTouchedAt = now;

      logger.warn(
        {
          key: slot.label,
          model: lease.model,
          tier: 2,
          reason: classified.reason,
          cooldownSec: Math.round(durationMs / 1000),
        },
        'Gemini key/model entered Tier 2 quota cooldown',
      );
      return classified;
    }

    // Tier 1: Transient / RPM Soft Backoff with Tier 1 -> Tier 2 escalation
    if (now - bucket.tier1WindowStart > this.tier1WindowMs) {
      bucket.tier1Hits = 0;
      bucket.tier1WindowStart = now;
    }
    bucket.tier1Hits += 1;
    bucket.lastTouchedAt = now;
    bucket.lastErrorReason = classified.reason;

    slot.consecutiveHardFails += 1;
    if (slot.consecutiveHardFails >= this.tier3HardFailThreshold) {
      slot.status = 'TIER3_QUARANTINED';
      slot.quarantineUntil = now + this.tier3QuarantineMs;
      slot.halfOpenInFlight = false;
      logger.error(
        {
          key: slot.label,
          model: lease.model,
          tier: 3,
          consecutiveHardFails: slot.consecutiveHardFails,
        },
        'Escalated key to Tier 3 quarantine after repeated consecutive failures',
      );
      return { ...classified, tier: 3 };
    }

    if (bucket.tier1Hits >= this.tier1EscalateHits) {
      const durationMs = this.applyJitter(this.tier2GenericMs, 0.05);
      bucket.cooldownTier = 2;
      bucket.cooldownUntil = now + durationMs;
      bucket.lastErrorReason = `escalated_${classified.reason}`;
      logger.warn(
        {
          key: slot.label,
          model: lease.model,
          tier: 2,
          tier1Hits: bucket.tier1Hits,
          cooldownSec: Math.round(durationMs / 1000),
        },
        'Escalated key/model from Tier 1 to Tier 2 cooldown',
      );
      return { ...classified, tier: 2 };
    }

    const expMs = Math.min(this.tier1MaxMs, this.tier1BaseMs * Math.pow(2, bucket.tier1Hits - 1));
    const retryAfterCapped =
      classified.retryAfterMs !== undefined
        ? Math.min(classified.retryAfterMs, LIMITS.KEY_POOL.TIER1_MAX_RETRY_AFTER_MS)
        : 0;
    const durationMs = Math.max(this.applyJitter(expMs, 0.2), retryAfterCapped);

    bucket.cooldownTier = 1;
    bucket.cooldownUntil = now + durationMs;

    logger.warn(
      {
        key: slot.label,
        model: lease.model,
        tier: 1,
        hits: bucket.tier1Hits,
        reason: classified.reason,
        cooldownSec: Math.round(durationMs / 1000),
      },
      'Gemini key/model entered Tier 1 soft cooldown',
    );
    return classified;
  }

  /**
   * 2D Failover Execution (Keys × Models):
   * Tries all healthy keys for `models[0]` before stepping down to `models[1]`, etc.
   */
  async executeWithFailover<T>(
    models: readonly string[],
    fn: (client: GoogleGenAI, model: string, lease: KeyLease) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<{ value: T; modelUsed: string; keyLabel: string }> {
    let lastError: unknown;
    let lastReason = 'no_healthy_keys';

    for (const model of models) {
      const triedKeys = new Set<number>();

      while (triedKeys.size < this.slots.length) {
        if (signal?.aborted) {
          throw new ExternalServiceError('Gemini request aborted by caller', {
            service: 'gemini-key-pool',
            aborted: true,
          });
        }

        const lease = this.acquire(model, triedKeys);
        if (!lease) break;
        triedKeys.add(lease.keyIndex);

        try {
          const value = await fn(lease.client, model, lease);
          this.reportSuccess(lease);
          return { value, modelUsed: model, keyLabel: lease.keyLabel };
        } catch (err) {
          lastError = err;
          const classified = this.reportFailure(lease, err);
          lastReason = classified.reason;

          if (!classified.shouldFailover) {
            throw err;
          }
        }
      }
    }

    throw new GeminiPoolExhaustedError({
      attemptedModels: models,
      earliestRetryAt: this.findEarliestRetryAt(models),
      now: this.now(),
      lastReason,
      cause: lastError,
    });
  }

  /** Rotates across all healthy keys for a single fixed model (e.g., embeddings or Decision 1). */
  async executeSingleModel<T>(
    model: string,
    fn: (client: GoogleGenAI, lease: KeyLease) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const res = await this.executeWithFailover([model], (client, _m, lease) => fn(client, lease), signal);
    return res.value;
  }

  /** Manually restores a quarantined/disabled key (useful for admin tools or tests). */
  resetKey(keyIndex: number): boolean {
    const slot = this.slots[keyIndex];
    if (!slot) return false;
    slot.status = 'HEALTHY';
    slot.quarantineUntil = 0;
    slot.halfOpenInFlight = false;
    slot.consecutiveHardFails = 0;
    slot.errorScore = 0;
    slot.lastErrorReason = undefined;
    slot.modelBuckets.clear();
    return true;
  }

  /** Prunes expired model cooldown buckets so RAM stays flat (called by AppCleanerJob). */
  pruneStaleBuckets(): number {
    const now = this.now();
    let pruned = 0;
    for (const slot of this.slots) {
      for (const [model, bucket] of slot.modelBuckets.entries()) {
        if (
          (bucket.cooldownTier === 0 || now >= bucket.cooldownUntil) &&
          now - bucket.lastTouchedAt > this.tier1WindowMs
        ) {
          slot.modelBuckets.delete(model);
          pruned += 1;
        }
      }
    }
    return pruned;
  }

  /** Sanitized health snapshot for `/health` — NEVER exposes raw API key strings. */
  getHealthSnapshot(): KeyPoolHealthSnapshot {
    const now = this.now();
    let healthyKeys = 0;
    let tier1CooldownKeys = 0;
    let tier2QuotaKeys = 0;
    let tier3QuarantinedKeys = 0;
    let permanentlyDisabledKeys = 0;

    const keys = this.slots.map((slot) => {
      const activeModelCooldowns: KeyBucketSnapshot[] = [];
      let maxBucketTier: 0 | 1 | 2 = 0;

      for (const [model, bucket] of slot.modelBuckets.entries()) {
        if (bucket.cooldownTier > 0 && now < bucket.cooldownUntil) {
          if (bucket.cooldownTier > maxBucketTier) maxBucketTier = bucket.cooldownTier;
          activeModelCooldowns.push({
            model,
            tier: bucket.cooldownTier,
            cooldownRemainingSec: Math.max(1, Math.ceil((bucket.cooldownUntil - now) / 1000)),
            lastReason: bucket.lastErrorReason,
          });
        }
      }

      let effectiveStatus: KeyHealthStatus = slot.status;
      if (slot.status === 'PERMANENTLY_DISABLED') {
        permanentlyDisabledKeys += 1;
      } else if (slot.status === 'TIER3_QUARANTINED' || slot.status === 'HALF_OPEN') {
        tier3QuarantinedKeys += 1;
      } else if (maxBucketTier === 2) {
        effectiveStatus = 'TIER2_QUOTA';
        tier2QuotaKeys += 1;
      } else if (maxBucketTier === 1) {
        effectiveStatus = 'TIER1_COOLDOWN';
        tier1CooldownKeys += 1;
      } else {
        healthyKeys += 1;
      }

      const quarantineRemainingSec =
        slot.status === 'TIER3_QUARANTINED' && Number.isFinite(slot.quarantineUntil) && now < slot.quarantineUntil
          ? Math.ceil((slot.quarantineUntil - now) / 1000)
          : 0;

      return {
        id: slot.label,
        status: effectiveStatus,
        errorScore: slot.errorScore,
        quarantineRemainingSec,
        lastReason: slot.lastErrorReason,
        activeModelCooldowns,
      };
    });

    return {
      totalKeys: this.slots.length,
      healthyKeys,
      tier1CooldownKeys,
      tier2QuotaKeys,
      tier3QuarantinedKeys,
      permanentlyDisabledKeys,
      keys,
    };
  }

  private getOrCreateBucket(slot: KeySlot, model: string, now: number): ModelBucketState {
    let bucket = slot.modelBuckets.get(model);
    if (!bucket) {
      if (slot.modelBuckets.size >= this.maxModelsPerKey) {
        let oldestKey: string | undefined;
        let oldestTs = Number.POSITIVE_INFINITY;
        for (const [k, b] of slot.modelBuckets.entries()) {
          if (b.lastTouchedAt < oldestTs) {
            oldestTs = b.lastTouchedAt;
            oldestKey = k;
          }
        }
        if (oldestKey) slot.modelBuckets.delete(oldestKey);
      }
      bucket = {
        tier1Hits: 0,
        tier1WindowStart: now,
        cooldownTier: 0,
        cooldownUntil: 0,
        lastTouchedAt: now,
      };
      slot.modelBuckets.set(model, bucket);
    }
    return bucket;
  }

  private findEarliestRetryAt(models: readonly string[]): number | null {
    const now = this.now();
    let earliest = Number.POSITIVE_INFINITY;

    for (const slot of this.slots) {
      if (slot.status === 'PERMANENTLY_DISABLED') continue;
      if (slot.status === 'TIER3_QUARANTINED') {
        if (slot.quarantineUntil > now && slot.quarantineUntil < earliest) {
          earliest = slot.quarantineUntil;
        }
        continue;
      }
      for (const model of models) {
        const bucket = slot.modelBuckets.get(model);
        if (bucket && bucket.cooldownUntil > now && bucket.cooldownUntil < earliest) {
          earliest = bucket.cooldownUntil;
        }
      }
    }

    return Number.isFinite(earliest) ? earliest : null;
  }

  private applyJitter(baseMs: number, factor: number): number {
    const delta = (this.random() * 2 - 1) * factor;
    return Math.max(1_000, Math.round(baseMs * (1 + delta)));
  }

  /** Google Gemini API RPD quotas reset at midnight US Pacific time (America/Los_Angeles). */
  private msUntilNextPacificMidnight(now: number): number {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    const parts = Object.fromEntries(fmt.formatToParts(new Date(now)).map((p) => [p.type, p.value]));
    const hour = Number(parts['hour'] ?? 0) % 24;
    const minute = Number(parts['minute'] ?? 0);
    const second = Number(parts['second'] ?? 0);
    const elapsedTodayMs = ((hour * 60 + minute) * 60 + second) * 1000;
    const remainingMs = Math.max(60_000, 86_400_000 - elapsedTodayMs);
    const jitterMs = 30_000 + Math.floor(this.random() * 90_000);
    return remainingMs + jitterMs;
  }
}
