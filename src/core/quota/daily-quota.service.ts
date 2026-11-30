import { LIMITS } from '../../config/limits.config.js';
import { formatUtcResetCountdown, getUtcDateKey } from '../../shared/date.helpers.js';
import { LruCache } from '../../shared/lru-cache.js';
import { logger } from '../../shared/logger.js';
import type { IQuotaRepository, IUsageFlusher } from '../ports/storage.port.js';

export interface QuotaStatus {
  dateKey: string;
  userUsed: number;
  userLimit: number;
  guildUsed?: number;
  guildLimit?: number;
  resetCountdown: string;
}

export interface QuotaCheckResult extends QuotaStatus {
  allowed: boolean;
  exceededScope?: 'user' | 'guild';
  shouldNotify: boolean;
}

export class DailyQuotaService {
  private readonly countCache: LruCache<string, number>;
  private readonly noticeCooldownCache: LruCache<string, number>;

  constructor(
    private readonly quotaRepo: IQuotaRepository,
    private readonly usageFlusher: IUsageFlusher,
  ) {
    this.countCache = new LruCache(
      LIMITS.CACHE.QUOTA_MAX_ENTRIES,
      LIMITS.CACHE.QUOTA_TTL_MS,
    );
    this.noticeCooldownCache = new LruCache(
      LIMITS.CACHE.QUOTA_MAX_ENTRIES,
      LIMITS.QUOTA.NOTICE_COOLDOWN_MS,
    );
  }

  private makeKey(dateKey: string, scopeType: 'user' | 'guild', scopeId: string): string {
    return `${dateKey}:${scopeType}:${scopeId}`;
  }

  private async getOrLoadCount(
    dateKey: string,
    scopeType: 'user' | 'guild',
    scopeId: string,
  ): Promise<number> {
    const key = this.makeKey(dateKey, scopeType, scopeId);
    const cached = this.countCache.get(key);
    if (cached !== undefined) return cached;

    try {
      const snapshot = await this.quotaRepo.getDailyUsage(dateKey, scopeType, scopeId);
      const count = snapshot?.msgCount ?? 0;
      this.countCache.set(key, count);
      return count;
    } catch (err) {
      logger.warn({ err, dateKey, scopeType, scopeId }, 'Quota hydration failed; defaulting to 0');
      this.countCache.set(key, 0);
      return 0;
    }
  }

  private shouldSendNotice(userId: string): boolean {
    const last = this.noticeCooldownCache.get(userId);
    const now = Date.now();
    if (last !== undefined && now - last < LIMITS.QUOTA.NOTICE_COOLDOWN_MS) {
      return false;
    }
    this.noticeCooldownCache.set(userId, now);
    return true;
  }

  async checkAndConsume(
    userId: string,
    guildId: string | null,
    guildLimit: number = LIMITS.QUOTA.GUILD_DAILY_MESSAGES,
    now: Date = new Date(),
  ): Promise<QuotaCheckResult> {
    const dateKey = getUtcDateKey(now);
    const userLimit = LIMITS.QUOTA.USER_DAILY_MESSAGES;
    const resetCountdown = formatUtcResetCountdown(now);

    const [userUsed, guildUsed] = await Promise.all([
      this.getOrLoadCount(dateKey, 'user', userId),
      guildId ? this.getOrLoadCount(dateKey, 'guild', guildId) : Promise.resolve(undefined),
    ]);

    if (userUsed >= userLimit) {
      return {
        allowed: false,
        exceededScope: 'user',
        shouldNotify: this.shouldSendNotice(userId),
        dateKey,
        userUsed,
        userLimit,
        guildUsed,
        guildLimit: guildId ? guildLimit : undefined,
        resetCountdown,
      };
    }

    if (guildId && guildUsed !== undefined && guildUsed >= guildLimit) {
      return {
        allowed: false,
        exceededScope: 'guild',
        shouldNotify: this.shouldSendNotice(userId),
        dateKey,
        userUsed,
        userLimit,
        guildUsed,
        guildLimit,
        resetCountdown,
      };
    }

    const nextUserUsed = userUsed + 1;
    this.countCache.set(this.makeKey(dateKey, 'user', userId), nextUserUsed);
    this.usageFlusher.enqueue({
      date: dateKey,
      scopeType: 'user',
      scopeId: userId,
      msgCount: 1,
    });

    let nextGuildUsed: number | undefined;
    if (guildId && guildUsed !== undefined) {
      nextGuildUsed = guildUsed + 1;
      this.countCache.set(this.makeKey(dateKey, 'guild', guildId), nextGuildUsed);
      this.usageFlusher.enqueue({
        date: dateKey,
        scopeType: 'guild',
        scopeId: guildId,
        msgCount: 1,
      });
    }

    return {
      allowed: true,
      shouldNotify: false,
      dateKey,
      userUsed: nextUserUsed,
      userLimit,
      guildUsed: nextGuildUsed,
      guildLimit: guildId ? guildLimit : undefined,
      resetCountdown,
    };
  }

  async getStatus(
    userId: string,
    guildId: string | null,
    guildLimit: number = LIMITS.QUOTA.GUILD_DAILY_MESSAGES,
    now: Date = new Date(),
  ): Promise<QuotaStatus> {
    const dateKey = getUtcDateKey(now);
    const userLimit = LIMITS.QUOTA.USER_DAILY_MESSAGES;
    const resetCountdown = formatUtcResetCountdown(now);

    const [userUsed, guildUsed] = await Promise.all([
      this.getOrLoadCount(dateKey, 'user', userId),
      guildId ? this.getOrLoadCount(dateKey, 'guild', guildId) : Promise.resolve(undefined),
    ]);

    return {
      dateKey,
      userUsed,
      userLimit,
      guildUsed,
      guildLimit: guildId ? guildLimit : undefined,
      resetCountdown,
    };
  }

  async checkAndConsumeMedia(
    guildId: string,
    limit: number = LIMITS.QUOTA.OWNER_MEDIA_DAILY_LIMIT,
    now: Date = new Date(),
  ): Promise<{ allowed: boolean; used: number; limit: number; resetCountdown: string }> {
    const dateKey = getUtcDateKey(now);
    const scopeId = `media:${guildId}`;
    const resetCountdown = formatUtcResetCountdown(now);
    const used = await this.getOrLoadCount(dateKey, 'guild', scopeId);

    if (used >= limit) {
      return { allowed: false, used, limit, resetCountdown };
    }

    const nextUsed = used + 1;
    this.countCache.set(this.makeKey(dateKey, 'guild', scopeId), nextUsed);
    this.usageFlusher.enqueue({
      date: dateKey,
      scopeType: 'guild',
      scopeId,
      msgCount: 1,
    });
    return { allowed: true, used: nextUsed, limit, resetCountdown };
  }

  async getMediaStatus(
    guildId: string,
    limit: number = LIMITS.QUOTA.OWNER_MEDIA_DAILY_LIMIT,
    now: Date = new Date(),
  ): Promise<{ used: number; limit: number; resetCountdown: string }> {
    const dateKey = getUtcDateKey(now);
    const used = await this.getOrLoadCount(dateKey, 'guild', `media:${guildId}`);
    return {
      used,
      limit,
      resetCountdown: formatUtcResetCountdown(now),
    };
  }

  sweepExpired(): number {
    return this.countCache.sweepExpired() + this.noticeCooldownCache.sweepExpired();
  }

  clearCaches(): void {
    this.countCache.clear();
    this.noticeCooldownCache.clear();
  }

  get cacheSize(): number {
    return this.countCache.size;
  }
}
