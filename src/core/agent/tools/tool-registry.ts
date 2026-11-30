import { LIMITS } from '../../../config/limits.config.js';
import { toSafeUserError } from '../../../shared/errors.js';
import { logger } from '../../../shared/logger.js';
import type { DiscordPermName } from '../../ports/discord-actions.port.js';
import type { ToolDeclaration } from '../../ports/llm.port.js';
import type {
  ICapabilityPack,
  ToolDispatchResult,
  ToolExecutionContext,
  ToolPermissionSpec,
  ToolRateLimitSpec,
  TurnToolSession,
} from './tool.types.js';

export interface ToolRegistryOptions {
  readonly maxRateLimitEntries?: number;
  readonly defaultTimeoutMs?: number;
}

/** Bounded sliding-window LRU rate limiter (0 timers, O(1) eviction, 300 MB heap safe). */
export class LruRateLimiter {
  private readonly store = new Map<string, number[]>();
  private readonly maxEntries: number;

  constructor(maxEntries: number = LIMITS.TOOLS.COOLDOWN_MAX_ENTRIES) {
    this.maxEntries = maxEntries;
  }

  /** Checks and records a hit. Returns 0 if allowed, or ms until next slot opens. */
  consume(key: string, spec: ToolRateLimitSpec, now = Date.now()): number {
    const cutoff = now - spec.windowMs;
    const prev = this.store.get(key);
    const active = prev ? prev.filter((ts) => ts > cutoff) : [];

    if (active.length >= spec.maxCalls) {
      this.touch(key, active);
      return Math.max(1, active[0]! + spec.windowMs - now);
    }

    active.push(now);
    this.touch(key, active);
    return 0;
  }

  pruneExpired(maxWindowMs = 300_000, now = Date.now()): number {
    const cutoff = now - maxWindowMs;
    let removed = 0;
    for (const [key, timestamps] of this.store) {
      const kept = timestamps.filter((ts) => ts > cutoff);
      if (kept.length === 0) {
        this.store.delete(key);
        removed += 1;
      } else if (kept.length !== timestamps.length) {
        this.store.set(key, kept);
      }
    }
    return removed;
  }

  clear(): void {
    this.store.clear();
  }

  get size(): number {
    return this.store.size;
  }

  private touch(key: string, timestamps: number[]): void {
    if (this.store.has(key)) this.store.delete(key);
    this.store.set(key, timestamps);
    if (this.store.size > this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) this.store.delete(oldestKey);
    }
  }
}

/**
 * Central ToolRegistry & 5-Gate Security Middleware:
 * 1. Existence, visibility & action enum validation
 * 2. Context scope (guildOnly/dmOnly) & anti-exfiltration lock
 * 3. Per-action caller permission gate (admin_only / mod_or_admin / author_or_admin)
 * 4. Bot channel permission gate
 * 5. Bounded LRU rate-limit & 6s AbortSignal.timeout
 */
export class ToolRegistry {
  private readonly packs = new Map<string, ICapabilityPack>();
  private readonly rateLimiter: LruRateLimiter;
  private readonly timeoutMs: number;

  constructor(options: ToolRegistryOptions = {}) {
    this.rateLimiter = new LruRateLimiter(
      options.maxRateLimitEntries ?? LIMITS.TOOLS.COOLDOWN_MAX_ENTRIES,
    );
    this.timeoutMs = options.defaultTimeoutMs ?? LIMITS.TOOLS.DEFAULT_TIMEOUT_MS;
  }

  register(pack: ICapabilityPack): this {
    if (this.packs.has(pack.name)) {
      throw new Error(`Duplicate capability pack registered: ${pack.name}`);
    }
    this.packs.set(pack.name, pack);
    return this;
  }

  /**
   * Computes visible declarations ONCE per turn in deterministic alphabetical order.
   * Guarantees byte-identical ToolDeclaration[] across all loop steps for Gemini prompt caching.
   */
  createTurnSession(ctx: ToolExecutionContext): TurnToolSession {
    const sortedPacks = [...this.packs.values()].sort((a, b) => a.name.localeCompare(b.name));
    const declarations: ToolDeclaration[] = [];
    const visibleToolNames = new Set<string>();
    const allowedActionsByTool = new Map<string, ReadonlySet<string>>();

    const useOnDemandRetrieval = ctx.routedToolPacks !== undefined && !ctx.decisionDegraded;
    for (const pack of sortedPacks) {
      if (!pack.isVisible(ctx)) continue;
      const rawDecl = pack.buildDeclaration(ctx);
      const isRouted = ctx.routedToolPacks?.has(pack.name) ?? false;
      const shouldDefer = useOnDemandRetrieval && !isRouted;
      const enriched: ToolDeclaration = shouldDefer
        ? {
            ...rawDecl,
            deferLoading: true,
            shortDescription: rawDecl.shortDescription ?? rawDecl.description.split('.')[0] + '.',
          }
        : useOnDemandRetrieval
          ? { ...rawDecl, deferLoading: false }
          : rawDecl;
      const decl = deepFreeze(enriched);
      declarations.push(decl);
      visibleToolNames.add(pack.name);

      const props = decl.parameters['properties'] as
        | Record<string, { enum?: readonly string[] }>
        | undefined;
      const enumVals = props?.[pack.discriminatorKey]?.enum ?? Object.keys(pack.actionPermissions);
      allowedActionsByTool.set(pack.name, new Set(enumVals));
    }

    const frozenDeclarations = Object.freeze(declarations);

    return {
      declarations: frozenDeclarations,
      dispatch: (toolName, args) =>
        this.dispatchWithGates(toolName, args, ctx, visibleToolNames, allowedActionsByTool),
    };
  }

  pruneRateLimits(): number {
    return this.rateLimiter.pruneExpired();
  }

  clearRateLimits(): void {
    this.rateLimiter.clear();
  }

  getRateLimitEntriesCount(): number {
    return this.rateLimiter.size;
  }

  private async dispatchWithGates(
    toolName: string,
    args: Readonly<Record<string, unknown>>,
    ctx: ToolExecutionContext,
    visibleToolNames: ReadonlySet<string>,
    allowedActionsByTool: ReadonlyMap<string, ReadonlySet<string>>,
  ): Promise<ToolDispatchResult> {
    // GATE 1: Existence, visibility & action validation
    const pack = this.packs.get(toolName);
    if (!pack) {
      return { ok: false, code: 'UNKNOWN_TOOL', error: `Unknown tool "${toolName}".` };
    }
    if (!visibleToolNames.has(toolName)) {
      return {
        ok: false,
        code: 'TOOL_HIDDEN',
        error: `Tool "${toolName}" is not available in this context.`,
      };
    }

    const rawAction = args[pack.discriminatorKey];
    const action = typeof rawAction === 'string' ? rawAction : '';
    const spec = pack.actionPermissions[action];
    const allowedActions = allowedActionsByTool.get(toolName);

    if (!spec || !allowedActions?.has(action)) {
      return {
        ok: false,
        code: 'INVALID_ACTION',
        error: `Action "${action || '(missing)'}" is not permitted on "${toolName}".`,
      };
    }

    // GATE 2: Context scope & anti-exfiltration lock
    if (spec.guildOnly && (ctx.isDm || !ctx.guildId)) {
      return {
        ok: false,
        code: 'SCOPE_DENIED',
        error: `"${toolName}.${action}" can only be used in a server.`,
      };
    }
    if (spec.dmOnly && !ctx.isDm) {
      return {
        ok: false,
        code: 'SCOPE_DENIED',
        error: `"${toolName}.${action}" can only be used in DMs.`,
      };
    }
    if (spec.blockWhenUrlContextActive && ctx.urlContextActive) {
      return {
        ok: false,
        code: 'EXFILTRATION_BLOCKED',
        error: `Blocked "${toolName}.${action}" while external URL context is active.`,
      };
    }

    // GATE 3: Per-action caller permission gate
    const callerDenied = this.checkCallerPermissions(spec, ctx);
    if (callerDenied) {
      return { ok: false, code: 'PERMISSION_DENIED', error: callerDenied };
    }

    // GATE 4: Bot channel permission gate
    if (!ctx.isDm && spec.requiredBotPerms?.length) {
      const missing: DiscordPermName[] = spec.requiredBotPerms.filter(
        (perm) => !ctx.botPermissions.has(perm),
      );
      if (missing.length > 0) {
        return {
          ok: false,
          code: 'BOT_MISSING_PERMS',
          error: `Bot lacks required channel permissions: ${missing.join(', ')}.`,
          missingPerms: missing,
        };
      }
    }

    // GATE 5: Bounded LRU rate limit & 6s AbortSignal.timeout
    if (spec.rateLimit) {
      const key = this.buildRateLimitKey(toolName, action, spec.rateLimit, args, ctx);
      const retryAfterMs = this.rateLimiter.consume(key, spec.rateLimit);
      if (retryAfterMs > 0) {
        return {
          ok: false,
          code: 'RATE_LIMITED',
          error: `Rate limit reached for "${toolName}.${action}". Try again in ${Math.ceil(retryAfterMs / 1000)}s.`,
          retryAfterMs,
        };
      }
    }

    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const signal = ctx.turnSignal
      ? AbortSignal.any([ctx.turnSignal, timeoutSignal])
      : timeoutSignal;

    try {
      return await raceWithAbort(pack.execute(action, args, ctx, signal), signal);
    } catch (err) {
      if (signal.aborted) {
        return {
          ok: false,
          code: 'TIMEOUT',
          error: `"${toolName}.${action}" timed out after ${this.timeoutMs}ms.`,
        };
      }
      logger.warn({ err, tool: toolName, action }, 'Tool pack execution threw error');
      return {
        ok: false,
        code: 'EXECUTION_ERROR',
        error: toSafeUserError(err, 'That action failed right now.'),
      };
    }
  }

  private checkCallerPermissions(spec: ToolPermissionSpec, ctx: ToolExecutionContext): string | null {
    if (spec.access === 'everyone' || spec.access === 'model_only') return null;

    if (ctx.callerPermissions.has('Administrator')) return null;

    if (spec.access === 'admin_only') {
      const hasModOverride =
        spec.modOverrideFlag !== undefined &&
        ctx.features.serverPolicy[spec.modOverrideFlag] === true &&
        (spec.requiredUserPerms?.some((p) => ctx.callerPermissions.has(p)) ?? false);

      return hasModOverride
        ? null
        : 'Permission denied: this action is restricted to server administrators.';
    }

    if (spec.access === 'mod_or_admin') {
      const hasModPerm =
        spec.requiredUserPerms?.some((p) => ctx.callerPermissions.has(p)) ?? false;
      return hasModPerm
        ? null
        : 'Permission denied: this action requires moderator or administrator permissions.';
    }

    // 'author_or_admin' is verified by the pack against the target bot message requester
    return null;
  }

  private buildRateLimitKey(
    toolName: string,
    action: string,
    spec: ToolRateLimitSpec,
    args: Readonly<Record<string, unknown>>,
    ctx: ToolExecutionContext,
  ): string {
    switch (spec.scope) {
      case 'channel':
        return `${toolName}:${action}:ch:${ctx.channelId}`;
      case 'guild':
        return `${toolName}:${action}:g:${ctx.guildId ?? 'dm'}`;
      case 'target': {
        const target = spec.targetArgKey ? String(args[spec.targetArgKey] ?? 'unknown') : 'unknown';
        return `${toolName}:${action}:t:${target}`;
      }
      case 'user':
      default:
        return `${toolName}:${action}:u:${ctx.userId}`;
    }
  }
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('Aborted'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('Aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function deepFreeze<T>(obj: T): Readonly<T> {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const value of Object.values(obj as Record<string, unknown>)) {
      deepFreeze(value);
    }
  }
  return obj;
}
