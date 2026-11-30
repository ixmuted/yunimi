import { GoogleGenAI } from '@google/genai';
import { LIMITS } from '../../config/limits.config.js';
import { ExternalServiceError } from '../../shared/errors.js';
import { logger } from '../../shared/logger.js';
import {
  GeminiPoolExhaustedError,
  classifyPoolError,
  maskApiKey,
  type ClassifiedKeyError,
  type CooldownTier,
  type GeminiKeyPoolConfig,
  type KeyBucketSnapshot,
  type KeyHealthStatus,
  type KeyLease,
  type KeyPoolHealthSnapshot,
  type KeySlot,
  type ModelBucketState,
} from './key-pool.classifier.js';

export {
  GeminiPoolExhaustedError,
  classifyPoolError,
  type ClassifiedKeyError,
  type CooldownTier,
  type GeminiKeyPoolConfig,
  type KeyBucketSnapshot,
  type KeyHealthStatus,
  type KeyLease,
  type KeyPoolHealthSnapshot,
};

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

  /** Returns whether `keyIndex` is currently eligible to serve requests (not disabled or quarantined). */
  isKeyAvailable(keyIndex: number): boolean {
    const slot = this.slots[keyIndex];
    if (!slot) return false;
    if (slot.status === 'PERMANENTLY_DISABLED' || slot.status === 'HALF_OPEN') return false;
    if (slot.status === 'TIER3_QUARANTINED') {
      return this.now() >= slot.quarantineUntil && !slot.halfOpenInFlight;
    }
    return true;
  }

  /**
   * Returns candidate key indices in key-first rotation order:
   * healthy keys before half-open-eligible keys, lowest errorScore first, then slot index (Key 1 -> Key 2).
   */
  getCandidateKeyIndices(): number[] {
    const now = this.now();
    const candidates: Array<{ slot: KeySlot; isHalfOpen: boolean }> = [];

    for (const slot of this.slots) {
      if (slot.status === 'PERMANENTLY_DISABLED' || slot.status === 'HALF_OPEN') continue;
      if (slot.status === 'TIER3_QUARANTINED') {
        if (now >= slot.quarantineUntil && !slot.halfOpenInFlight) {
          candidates.push({ slot, isHalfOpen: true });
        }
        continue;
      }
      candidates.push({ slot, isHalfOpen: false });
    }

    candidates.sort((a, b) => {
      if (a.isHalfOpen !== b.isHalfOpen) return a.isHalfOpen ? 1 : -1;
      if (a.slot.errorScore !== b.slot.errorScore) return a.slot.errorScore - b.slot.errorScore;
      return a.slot.index - b.slot.index;
    });

    return candidates.map((c) => c.slot.index);
  }

  /**
   * Acquires a lease specifically for `(keyIndex, model)` if both the key and that model's bucket are ready.
   * Synchronously claims Half-Open single-probe lock before any `await`.
   */
  acquireForKey(keyIndex: number, model: string): KeyLease | null {
    const slot = this.slots[keyIndex];
    if (!slot) return null;
    const now = this.now();

    if (slot.status === 'PERMANENTLY_DISABLED' || slot.status === 'HALF_OPEN') return null;

    let isHalfOpen = false;
    if (slot.status === 'TIER3_QUARANTINED') {
      if (now >= slot.quarantineUntil && !slot.halfOpenInFlight) {
        isHalfOpen = true;
      } else {
        return null;
      }
    } else {
      const bucket = slot.modelBuckets.get(model);
      if (bucket && bucket.cooldownTier > 0 && now < bucket.cooldownUntil) {
        return null;
      }
    }

    slot.lastUsedAt = now;
    if (isHalfOpen) {
      slot.status = 'HALF_OPEN';
      slot.halfOpenInFlight = true;
    }

    return {
      keyIndex: slot.index,
      keyLabel: slot.label,
      model,
      client: slot.client,
      isHalfOpenProbe: isHalfOpen,
    };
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
   * Key-First 2D Failover Execution (Key 1 [all models] -> Key 2 [all models]):
   * Exhausts all models in `models` on the current healthy key before rotating to the next key.
   * Immediately skips remaining models on a key if it enters Tier 3 quarantine/permanent disable.
   */
  async executeWithFailover<T>(
    models: readonly string[],
    fn: (client: GoogleGenAI, model: string, lease: KeyLease) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<{ value: T; modelUsed: string; keyLabel: string }> {
    let lastError: unknown;
    let lastReason = 'no_healthy_keys';

    const keyOrder = this.getCandidateKeyIndices();
    for (const keyIndex of keyOrder) {
      for (const model of models) {
        if (signal?.aborted) {
          throw new ExternalServiceError('Gemini request aborted by caller', {
            service: 'gemini-key-pool',
            aborted: true,
          });
        }

        if (!this.isKeyAvailable(keyIndex)) break;
        const lease = this.acquireForKey(keyIndex, model);
        if (!lease) continue;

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
          if (classified.tier === 3) {
            break;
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
