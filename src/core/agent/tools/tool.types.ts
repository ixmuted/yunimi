// Pure hexagonal core — ZERO discord.js, mongodb, or @google/genai imports.

import type { DiscordPermName } from '../../ports/discord-actions.port.js';
import type { LlmCitation, ToolDeclaration } from '../../ports/llm.port.js';
import type { MemoryContext } from '../../ports/memory.port.js';
import type { ConversationMessage } from '../../ports/storage.port.js';
import type { NormalizedMessage } from '../../ports/transport.port.js';

export type ToolAccessLevel =
  | 'everyone'
  | 'model_only'
  | 'author_or_admin'
  | 'mod_or_admin'
  | 'admin_only';

export type RateLimitScope = 'user' | 'channel' | 'target' | 'guild';

export interface ToolRateLimitSpec {
  readonly maxCalls: number;
  readonly windowMs: number;
  readonly scope: RateLimitScope;
  readonly targetArgKey?: string;
}

export interface ServerToolPolicyFlags {
  readonly allowModPin: boolean;
}

export interface ToolPermissionSpec {
  readonly access: ToolAccessLevel;
  readonly guildOnly?: boolean;
  readonly dmOnly?: boolean;
  readonly requiredUserPerms?: readonly DiscordPermName[];
  readonly modOverrideFlag?: keyof ServerToolPolicyFlags;
  readonly requiredBotPerms?: readonly DiscordPermName[];
  readonly rateLimit?: ToolRateLimitSpec;
  readonly blockWhenUrlContextActive?: boolean;
}

export interface ToolFeatureFlags {
  readonly userMemoryEnabled: boolean;
  readonly serverMemoryEnabled: boolean;
  readonly giphyEnabled: boolean;
  readonly googleSearchEnabled?: boolean;
  readonly serverPolicy: ServerToolPolicyFlags;
}

/** Request-scoped collector — GC'd automatically at end of turn (zero global RAM leaks). */
export interface ToolSideEffectCollector {
  readonly pendingGifs: Array<{ url: string; title?: string }>;
  readonly pendingStickers: string[];
  readonly pendingMemes: Array<{
    url: string;
    title: string;
    subreddit: string;
    postLink?: string;
  }>;
  readonly extraCitations: LlmCitation[];
  abortReply: boolean;
  memoryMutated: boolean;
  searchMemoryExecuted: boolean;
}

export function createEmptySideEffects(): ToolSideEffectCollector {
  return {
    pendingGifs: [],
    pendingStickers: [],
    pendingMemes: [],
    extraCitations: [],
    abortReply: false,
    memoryMutated: false,
    searchMemoryExecuted: false,
  };
}

export interface LastBotMessageRecord {
  readonly messageId: string;
  readonly channelId: string;
  readonly requesterUserId: string;
  readonly createdAt: number;
}

export interface ToolExecutionContext {
  readonly userId: string;
  readonly guildId?: string;
  readonly channelId: string;
  readonly isDm: boolean;
  readonly isOwnerGuild?: boolean;
  readonly timezone: string;
  readonly allowedChannels: ReadonlySet<string>;
  readonly callerPermissions: ReadonlySet<DiscordPermName>;
  readonly botPermissions: ReadonlySet<DiscordPermName>;
  readonly features: ToolFeatureFlags;
  readonly memoryCtx: MemoryContext;
  readonly currentMessage: NormalizedMessage;
  readonly recentMessages: readonly ConversationMessage[];
  readonly sideEffects: ToolSideEffectCollector;
  readonly getLastBotMessage: (channelId: string) => LastBotMessageRecord | undefined;
  /** Capability pack names predicted by Decision 1 to load eagerly; all other visible packs are deferred via tool_search. */
  readonly routedToolPacks?: ReadonlySet<string>;
  /** True when Decision 1 failed/degraded so downstream layers fail open safely. */
  readonly decisionDegraded?: boolean;
  /** True when url_context is active on this turn (blocks memory.search exfiltration). */
  urlContextActive: boolean;
  readonly turnSignal?: AbortSignal;
}

export type ToolErrorCode =
  | 'UNKNOWN_TOOL'
  | 'TOOL_HIDDEN'
  | 'INVALID_ACTION'
  | 'SCOPE_DENIED'
  | 'EXFILTRATION_BLOCKED'
  | 'PERMISSION_DENIED'
  | 'BOT_MISSING_PERMS'
  | 'RATE_LIMITED'
  | 'TIMEOUT'
  | 'EXECUTION_ERROR';

export interface ToolSuccessResult {
  readonly ok: true;
  readonly data: Readonly<Record<string, unknown>>;
}

export interface ToolErrorResult {
  readonly ok: false;
  readonly code: ToolErrorCode;
  readonly error: string;
  readonly retryAfterMs?: number;
  readonly missingPerms?: readonly DiscordPermName[];
}

export type ToolDispatchResult = ToolSuccessResult | ToolErrorResult;

/**
 * Action-Multiplexed Capability Pack interface.
 * Each pack owns 1 compact tool declaration and N per-action permission specs.
 */
export interface ICapabilityPack<TAction extends string = string> {
  readonly name: string;
  readonly discriminatorKey: string;
  readonly actionPermissions: Readonly<Record<TAction, ToolPermissionSpec>>;

  isVisible(ctx: ToolExecutionContext): boolean;
  buildDeclaration(ctx: ToolExecutionContext): ToolDeclaration;
  execute(
    action: TAction,
    args: Readonly<Record<string, unknown>>,
    ctx: ToolExecutionContext,
    signal: AbortSignal,
  ): Promise<ToolDispatchResult>;
}

/** Frozen per-turn session guaranteeing byte-identical ToolDeclaration[] across loop steps. */
export interface TurnToolSession {
  readonly declarations: readonly ToolDeclaration[];
  dispatch(toolName: string, args: Readonly<Record<string, unknown>>): Promise<ToolDispatchResult>;
}
