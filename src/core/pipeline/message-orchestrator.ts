import { randomUUID } from 'node:crypto';
import { parseOwnerUserIds } from '../../config/env.schema.js';
import { LIMITS } from '../../config/limits.config.js';
import {
  FAST_MODE_MAX_OUTPUT_TOKENS,
  FORCED_THINKING_LEVEL,
  MODELS,
  type ModelId,
} from '../../config/models.config.js';
import { getSafetySettings } from '../../config/safety.config.js';
import { formatUserIdentity } from '../../transport/discord/ingestion/mention.resolver.js';
import {
  RateLimitError,
  isSafetyError,
  toSafeUserError,
} from '../../shared/errors.js';
import { logger } from '../../shared/logger.js';
import { formatMessageTimestamp } from '../../shared/date.helpers.js';
import { truncateText } from '../../shared/text.helpers.js';
import type { ToolLoopOrchestrator } from '../agent/tool-loop.orchestrator.js';
import {
  createEmptySideEffects,
  type LastBotMessageRecord,
} from '../agent/tools/tool.types.js';
import type { MediaRouterService } from '../conversation/media-router.service.js';
import {
  dedupeRecentMessages,
  formatLocationMetadata,
  type PromptAssembler,
} from '../conversation/prompt-assembler.js';
import { createMemoryDeadline } from '../memory/deadline.js';
import type { EpisodicService } from '../memory/episodic.service.js';
import type { GuildMemoryService } from '../memory/guild-memory.service.js';
import { memoryMetrics } from '../memory/memory-metrics.js';
import type { MemoryService } from '../memory/memory.service.js';
import type { PostReplyQueue } from '../memory/post-reply-queue.js';
import type { MemorySessionBatcher } from '../memory/session-batcher.js';
import type { DiscordPermName } from '../ports/discord-actions.port.js';
import type { IFileSearchPort } from '../ports/files.port.js';
import type { ILlmPort, LlmTurnMessage, LlmUsage } from '../ports/llm.port.js';
import type { MemoryContext } from '../ports/memory.port.js';
import type {
  ConversationMessage,
  IConversationRepository,
  IIdempotencyRepository,
} from '../ports/storage.port.js';
import type {
  ITransportPort,
  NormalizedMessage,
} from '../ports/transport.port.js';
import type { BudgetGuardService } from '../quota/budget-guard.service.js';
import type { DailyQuotaService } from '../quota/daily-quota.service.js';
import type { RateLimiterService } from '../quota/rate-limiter.service.js';
import type { EffectiveSettingsService } from '../settings/effective-settings.service.js';
import type { TriageService } from './triage.service.js';

const EMPTY_PERMS: ReadonlySet<DiscordPermName> = new Set();

export interface MessageOrchestratorDeps {
  systemPrompt: string;
  normalSystemPrompt?: string;
  fastSystemPrompt?: string;
  fastLlm?: ILlmPort;
  primaryChatModel?: ModelId;
  ownerGuildId: string | ReadonlySet<string>;
  ownerUserId?: string | ReadonlySet<string>;
  enableGoogleSearch: boolean;
  enableFileSearch: boolean;
  enableMemory?: boolean;
  giphyEnabled?: boolean;
  fileSearchStoreName?: string;
  idempotencyRepo: IIdempotencyRepository;
  conversationRepo: IConversationRepository;
  settingsService: EffectiveSettingsService;
  quotaService: DailyQuotaService;
  rateLimiter: RateLimiterService;
  budgetGuard: BudgetGuardService;
  mediaRouter: MediaRouterService;
  triageService: TriageService;
  promptAssembler: PromptAssembler;
  toolLoop: ToolLoopOrchestrator;
  transport: ITransportPort;
  getLastBotMessage?: (channelId: string) => LastBotMessageRecord | undefined;
  fileSearch?: IFileSearchPort;
  memoryService?: MemoryService;
  guildMemoryService?: GuildMemoryService;
  sessionBatcher?: MemorySessionBatcher;
  episodicService?: EpisodicService;
  postReplyQueue?: PostReplyQueue;
}

export function buildConversationKey(
  guildId: string | null,
  channelId: string,
  userId: string,
  serverChatHistory = false,
  crossContextEnabled = false,
): string {
  if (guildId && serverChatHistory) return `guild:${guildId}:shared`;
  if (crossContextEnabled) return `user:${userId}`;
  if (!guildId) return `dm:${userId}`;
  return `guild:${guildId}:channel:${channelId}`;
}

export class MessageOrchestrator {
  constructor(private readonly deps: MessageOrchestratorDeps) {}

  async handleBatch(messages: NormalizedMessage[]): Promise<void> {
    if (messages.length === 0) return;
    const primary = messages[messages.length - 1]!;
    if (messages.length === 1) {
      await this.handleMessage(primary);
      return;
    }

    const merged: NormalizedMessage = {
      ...primary,
      content: messages.map((m) => m.content).filter(Boolean).join('\n'),
      cleanContent: messages.map((m) => m.cleanContent).filter(Boolean).join('\n'),
      mentionedUserIds: Array.from(new Set(messages.flatMap((m) => m.mentionedUserIds))),
      liveRoles: primary.liveRoles,
      media: messages.flatMap((m) => m.media),
      forwards: messages.flatMap((m) => m.forwards),
      detectedUrls: Array.from(new Set(messages.flatMap((m) => m.detectedUrls))),
      mediaWarnings: messages.flatMap((m) => m.mediaWarnings),
    };
    await this.handleMessage(merged);
  }

  async handleMessage(message: NormalizedMessage): Promise<void> {
    const acquired = await this.deps.idempotencyRepo.tryAcquire(message.messageId);
    if (!acquired) return;

    const effective = await this.deps.settingsService.resolveEffectiveSettings(
      message.authorId,
      message.guildId,
    );

    if (
      message.guildId &&
      effective.allowedChannels.length > 0 &&
      !effective.allowedChannels.includes(message.channelId)
    ) {
      return;
    }

    // Budget guard degrades gracefully to free Gemma 4 instead of blocking the bot
    const budgetDegradedToGemma = this.deps.budgetGuard.isTripped();
    if (budgetDegradedToGemma) {
      logger.warn(
        { userId: message.authorId, guildId: message.guildId },
        'Monthly budget guard tripped; degrading chat turn to free Gemma 4 fallback',
      );
    }

    try {
      this.deps.rateLimiter.consume(message.authorId, message.guildId);
    } catch (err) {
      if (err instanceof RateLimitError) {
        await this.deps.transport.sendNotice(
          message.channelId,
          message.messageId,
          err.userMessage,
          true,
        );
        return;
      }
      throw err;
    }

    const ownerUserIds = parseOwnerUserIds(this.deps.ownerUserId);
    const hasOwnerPrivileges = Boolean(
      message.isOwnerGuild || message.isOwnerUser || ownerUserIds.has(message.authorId),
    );

    // Everyone except owner server / owner user IDs is locked to Fast Mode (no Gemma fallback or switching)
    const shouldUseFastMode = hasOwnerPrivileges ? effective.fastMode : true;
    if (shouldUseFastMode) {
      if (!this.deps.fastLlm) {
        if (!hasOwnerPrivileges) {
          await this.deps.transport.sendNotice(
            message.channelId,
            message.messageId,
            'Something went wrong on my end — try again in a moment.',
            true,
          );
          return;
        }
      } else {
        const handledByFastMode = await this.handleFastModeTurn(
          message,
          effective,
          this.deps.fastLlm,
          hasOwnerPrivileges,
        );
        if (handledByFastMode || !hasOwnerPrivileges) return;
        logger.warn(
          { messageId: message.messageId, guildId: message.guildId },
          'All Groq fast models failed; falling back to full Gemma chat pipeline (with memory & tools if enabled)',
        );
      }
    }

    // Run Decision 1 triage BEFORE consuming daily quota or starting typing indicators
    const forwardedContent = message.forwards
      .map((f) => [f.content, f.embedsText].filter(Boolean).join('\n'))
      .filter(Boolean)
      .join('\n---\n');
    const replyContent = message.replyContext
      ? [
          message.replyContext.content,
          message.replyContext.embedsText,
          message.replyContext.forwardedText,
        ]
          .filter(Boolean)
          .join('\n')
      : undefined;

    const memoryEnabledGlobal = this.deps.enableMemory !== false;
    const userMemoryOn = memoryEnabledGlobal && hasOwnerPrivileges && effective.memoryEnabled;
    const serverMemoryOn =
      memoryEnabledGlobal &&
      message.isOwnerGuild &&
      Boolean(message.guildId) &&
      effective.serverMemoryEnabled;
    const convKey = buildConversationKey(
      message.guildId,
      message.channelId,
      message.authorId,
      effective.serverChatHistory,
      effective.crossContextEnabled,
    );

    // Phase 1: Fire-and-forget cache warm-up IN PARALLEL with Decision 1 triage (zero embeddings)
    const warmupT0 = performance.now();
    if (userMemoryOn) this.deps.memoryService?.warmUp(message.authorId);
    if (serverMemoryOn && message.guildId) this.deps.guildMemoryService?.warmUpGuild(message.guildId);
    if (userMemoryOn || serverMemoryOn) this.deps.episodicService?.warmUp(convKey);
    memoryMetrics.recordStage('warmup', performance.now() - warmupT0);

    const triage = await this.deps.triageService.evaluate({
      userMessage: message.cleanContent,
      hasMedia:
        message.media.length > 0 ||
        (message.replyContext?.media.length ?? 0) > 0 ||
        message.forwards.some((f) => f.media.length > 0),
      hasUrls: message.detectedUrls.length > 0,
      hasForwardedContent: message.forwards.length > 0,
      forwardedContent: forwardedContent || undefined,
      replyContent: replyContent || undefined,
      guildId: message.guildId,
      isOwnerGuild: hasOwnerPrivileges,
    });

    if (triage.isSevereViolation || triage.isPromptInjection) {
      await this.deps.transport.sendNotice(
        message.channelId,
        message.messageId,
        "I can't help with that request.",
        true,
      );
      return;
    }

    const quota = await this.deps.quotaService.checkAndConsume(
      message.authorId,
      message.guildId,
      effective.dailyGuildLimit,
    );

    if (!quota.allowed) {
      if (quota.shouldNotify) {
        const scopeLabel = quota.exceededScope === 'guild' ? "This server's" : 'Your';
        const limit =
          quota.exceededScope === 'guild'
            ? (quota.guildLimit ?? LIMITS.QUOTA.GUILD_DAILY_MESSAGES)
            : quota.userLimit;
        await this.deps.transport.sendNotice(
          message.channelId,
          message.messageId,
          `${scopeLabel} daily limit of ${limit.toLocaleString('en-US')} messages has been reached. Resets at 00:00 UTC (in ${quota.resetCountdown}).`,
          true,
        );
      }
      return;
    }

    const streamHandle = await this.deps.transport.startStreamReply(
      message,
      effective.responseFormat,
    );

    try {
      // Phase 1: ALL memory/guild/episodic/file prefetch runs BEFORE acquiring an LLM slot,
      // hard-bounded by ONE shared 300ms deadline so memory never stalls replies or holds LLM slots.
      const memTotalT0 = performance.now();
      const deadline = createMemoryDeadline(LIMITS.MEMORY_V2.PREFETCH_DEADLINE_MS);
      const recentMessages = await deadline.race(
        this.deps.conversationRepo.getRecent(convKey, LIMITS.CONTEXT.MAX_RECENT_MESSAGES),
        () => [],
      );

      const recentSpeakerIds = Array.from(
        new Set(
          [...recentMessages]
            .reverse()
            .map((m) => m.authorId)
            .filter((id): id is string => Boolean(id && id !== message.authorId)),
        ),
      ).slice(0, 4);

      const memoryCtx: MemoryContext = message.guildId
        ? { kind: 'guild', userId: message.authorId, guildId: message.guildId }
        : { kind: 'dm', userId: message.authorId };

      const shouldPrefetchMemory = userMemoryOn && triage.needsMemoryPrefetch !== false;

      const [userMemory, guildMemory, episodicSummaries, fileSearchChunks] = await Promise.all([
        this.deps.memoryService && shouldPrefetchMemory
          ? this.deps.memoryService.prefetch({
              ctx: memoryCtx,
              queryText: message.cleanContent,
              userMemoryEnabled: userMemoryOn,
              deadline,
            })
          : Promise.resolve(undefined),
        this.deps.guildMemoryService && message.guildId && serverMemoryOn
          ? this.deps.guildMemoryService.prefetch({
              ctx: memoryCtx,
              serverMemoryEnabled: true,
              mentionedUserIds: message.mentionedUserIds,
              replyToUserId: message.replyContext?.authorId,
              recentSpeakerIds,
              liveRoles: message.liveRoles,
              deadline,
            })
          : Promise.resolve(undefined),
        this.deps.episodicService && (userMemoryOn || serverMemoryOn)
          ? this.deps.episodicService.prefetchRecent(convKey, new Date(), deadline).catch(() => [])
          : Promise.resolve([]),
        this.deps.enableFileSearch &&
        hasOwnerPrivileges &&
        this.deps.fileSearch &&
        message.cleanContent.length > 0
          ? deadline.race(
              this.deps.fileSearch
                .search(message.cleanContent, this.deps.fileSearchStoreName ?? 'default', 3)
                .catch(() => []),
              () => [],
            )
          : Promise.resolve([]),
      ]);
      memoryMetrics.recordStage('total_memory', performance.now() - memTotalT0);

      let postReplyWork: (() => Promise<void>) | null = null;

      await this.deps.rateLimiter.withLlmSlot(async () => {
        const hasAnyMedia =
          hasOwnerPrivileges &&
          (message.media.length > 0 ||
            (message.replyContext?.media.length ?? 0) > 0 ||
            message.forwards.some((f) => f.media.length > 0));
        const mediaResult = hasAnyMedia
          ? await this.deps.mediaRouter.routeMedia(message)
          : { parts: [], warnings: message.mediaWarnings, notes: [] };

        const activeSystemPrompt = hasOwnerPrivileges
          ? this.deps.systemPrompt
          : (this.deps.normalSystemPrompt ?? this.deps.systemPrompt);

        const assembled = this.deps.promptAssembler.assemble({
          baseSystemPrompt: activeSystemPrompt,
          recentMessages,
          currentMessage: message,
          mediaParts: mediaResult.parts,
          mediaNotes: mediaResult.notes,
          fileSearchChunks,
          userTimezone: effective.timezone,
          userMemory,
          guildMemory,
          episodicSummaries,
          customPersonality: effective.customPersonality,
        });

        const urlContextEnabled = triage.needsUrlContext && message.detectedUrls.length > 0;
        const sideEffects = createEmptySideEffects();
        const activeModel: ModelId = budgetDegradedToGemma
          ? MODELS.GEMMA_31B
          : (this.deps.primaryChatModel ?? MODELS.GEMMA_31B);

        const loopResult = await this.deps.toolLoop.run({
          model: activeModel,
          systemInstruction: assembled.systemInstruction,
          initialInput: assembled.turns,
          enableUrlContext: urlContextEnabled,
          enableGoogleSearch: this.deps.enableGoogleSearch && triage.needsGoogleSearch,
          // Only attach Gemini's paid server-side file_search tool when a Gemini store resource is explicitly configured
          fileSearchStoreName:
            this.deps.enableFileSearch &&
            hasOwnerPrivileges &&
            this.deps.fileSearchStoreName?.startsWith('fileSearchStores/')
              ? this.deps.fileSearchStoreName
              : undefined,
          customApiKey: effective.customGeminiApiKey ?? undefined,
          streamHandle,
          toolContext: {
            userId: message.authorId,
            guildId: message.guildId ?? undefined,
            channelId: message.channelId,
            isDm: message.isDm,
            isOwnerGuild: hasOwnerPrivileges,
            timezone: effective.timezone,
            allowedChannels: new Set(effective.allowedChannels),
            callerPermissions: message.callerPermissions ?? EMPTY_PERMS,
            botPermissions: message.botPermissions ?? EMPTY_PERMS,
            features: {
              userMemoryEnabled: userMemoryOn,
              serverMemoryEnabled: serverMemoryOn,
              giphyEnabled: Boolean(this.deps.giphyEnabled),
              googleSearchEnabled: this.deps.enableGoogleSearch,
              serverPolicy: { allowModPin: false },
            },
            memoryCtx,
            currentMessage: message,
            recentMessages,
            sideEffects,
            getLastBotMessage: (chId) => this.deps.getLastBotMessage?.(chId),
            routedToolPacks: new Set(triage.routedToolPacks ?? []),
            decisionDegraded: triage.decisionDegraded,
            urlContextActive: urlContextEnabled,
          },
        });

        const warningBanner =
          mediaResult.warnings.length > 0
            ? `\n\n-# ${mediaResult.warnings.join(' ')}`
            : '';
        const memoryFooter =
          loopResult.memoryMutated && effective.memoryShowFooter
            ? 'memory updated'
            : undefined;

        const finalOutput = `${loopResult.finalText || 'Done.'}${warningBanner}${
          memoryFooter && effective.responseFormat === 'text' ? `\n\n-# ${memoryFooter}` : ''
        }`;

        await streamHandle.finalize(finalOutput, {
          format: effective.responseFormat,
          citations: loopResult.citations,
          footerText: memoryFooter,
          sideEffects: loopResult.sideEffects,
        });

        // Phase 1: Capture post-reply work and release the LLM slot immediately after finalize()
        postReplyWork = async () => {
          if (!loopResult.sideEffects.abortReply) {
            const now = new Date();
            const userRecord: ConversationMessage = {
              role: 'user',
              content: truncateText(
                message.cleanContent || '[Media message]',
                LIMITS.CONTEXT.MAX_CHARS_PER_MESSAGE,
              ),
              authorId: message.authorId,
              authorName: message.authorName,
              messageId: message.messageId,
              timestamp: new Date(message.timestampIso),
            };
            const modelRecord: ConversationMessage = {
              role: 'model',
              content: truncateText(
                loopResult.finalText || 'Done.',
                LIMITS.CONTEXT.MAX_CHARS_PER_MESSAGE,
              ),
              timestamp: now,
            };

            await this.deps.conversationRepo.append(
              convKey,
              [userRecord, modelRecord],
              LIMITS.CONTEXT.MAX_RECENT_MESSAGES,
            );

            const hasSocialCue =
              serverMemoryOn &&
              (message.mentionedUserIds.length > 0 || Boolean(message.replyContext));
            if (
              this.deps.sessionBatcher &&
              (userMemoryOn || serverMemoryOn) &&
              (triage.memoryWorthy || hasSocialCue) &&
              message.cleanContent.trim().length > 0
            ) {
              this.deps.sessionBatcher.enqueueTurn({
                _id: randomUUID(),
                userId: message.authorId,
                guildId: message.guildId ?? undefined,
                channelId: message.channelId,
                messageId: message.messageId,
                authorDisplayName: message.authorName,
                authorText: message.cleanContent,
                assistantText: loopResult.finalText.slice(0, 500),
                mentionedUserIds: message.mentionedUserIds,
                replyToUserId: message.replyContext?.authorId,
                recentSpeakerIds,
                liveRoles: message.liveRoles,
                userMemoryEnabled: userMemoryOn,
                serverMemoryEnabled: serverMemoryOn,
                createdAt: now,
              });
            }
          }

          this.deps.budgetGuard.recordUsage({
            model: loopResult.modelUsed,
            userId: message.authorId,
            guildId: message.guildId,
            usage: loopResult.totalUsage,
            decisionTokens: triage.decisionTokens,
          });
        };
      });

      if (postReplyWork) {
        if (this.deps.postReplyQueue) {
          this.deps.postReplyQueue.enqueue(`post-reply:${message.messageId}`, postReplyWork);
        } else {
          await (postReplyWork as () => Promise<void>)();
        }
      }
    } catch (err) {
      if (isSafetyError(err)) {
        await streamHandle.fail("I can't help with that request.");
        return;
      }
      logger.error(
        { err, messageId: message.messageId, guildId: message.guildId },
        'Failed to process message turn',
      );
      await streamHandle.fail(
        toSafeUserError(err, 'Something went wrong on my end — try again in a moment.'),
      );
    } finally {
      streamHandle.stopTyping();
    }
  }

  private async handleFastModeTurn(
    message: NormalizedMessage,
    effective: Awaited<ReturnType<EffectiveSettingsService['resolveEffectiveSettings']>>,
    fastLlm: ILlmPort,
    allowGemmaFallback = false,
  ): Promise<boolean> {
    const convKey = buildConversationKey(
      message.guildId,
      message.channelId,
      message.authorId,
      false,
      false,
    );

    const streamHandle = await this.deps.transport.startStreamReply(
      message,
      effective.responseFormat,
    );

    let emittedAnyText = false;
    try {
      const rawRecentMessages = await this.deps.conversationRepo
        .getRecent(convKey, LIMITS.CONTEXT.FAST_MODE_RECENT_MESSAGES)
        .catch(() => [] as ConversationMessage[]);
      const recentMessages = dedupeRecentMessages(rawRecentMessages, message.messageId);

      const basePrompt = this.deps.fastSystemPrompt ?? this.deps.systemPrompt;
      const systemInstruction = effective.customPersonality
        ? `${basePrompt}\n\n[Custom Persona Override]\n${effective.customPersonality}`
        : basePrompt;

      const turns: LlmTurnMessage[] = recentMessages.map((m) => {
        // Only prefix user turns with timestamps so the model never mimics `[timestamp]` in its own replies
        const ts = m.role === 'user' ? formatMessageTimestamp(m.timestamp, effective.timezone) : '';
        const tsPrefix = ts ? `[${ts}] ` : '';
        const authorPrefix = m.role === 'user' && m.authorName ? `[${m.authorName}]: ` : '';
        return {
          role: m.role,
          parts: [
            {
              type: 'text',
              text: `${tsPrefix}${authorPrefix}${m.content}`,
            },
          ],
        };
      });

      const currentParts: string[] = [];
      const userTs = formatMessageTimestamp(message.timestampIso, effective.timezone);
      const tokyoTs = formatMessageTimestamp(message.timestampIso, 'Asia/Tokyo');
      currentParts.push(
        `[User: ${formatUserIdentity({
          id: message.authorId,
          username: message.authorUsername,
          displayName: message.authorName,
          nickname: message.authorNickname,
          globalName: message.authorGlobalName,
        })}${userTs ? ` | User Time: ${userTs} (${effective.timezone})` : ''}${tokyoTs ? ` | Tokyo Time: ${tokyoTs}` : ''} | ${formatLocationMetadata(message)}]`,
      );
      if (message.replyContext?.content) {
        const r = message.replyContext;
        const replyTs = formatMessageTimestamp(r.timestampIso, effective.timezone);
        currentParts.push(
          `[Replying to ${formatUserIdentity({
            id: r.authorId,
            username: r.authorUsername,
            displayName: r.authorName,
            nickname: r.authorNickname,
            globalName: r.authorGlobalName,
          })}${replyTs ? ` | Sent: ${replyTs}` : ''}: "${truncateText(r.content, 240)}"]`,
        );
      }
      const userBody = message.cleanContent.trim() || '[Empty message]';
      currentParts.push(userBody);
      if (message.mentionsBlock) {
        currentParts.push(message.mentionsBlock);
      }
      turns.push({
        role: 'user',
        parts: [{ type: 'text', text: currentParts.join('\n') }],
      });

      let postReplyWork: (() => Promise<void>) | null = null;
      let quotaExceeded = false;

      await this.deps.rateLimiter.withLlmSlot(async () => {
        let accumulatedText = '';
        let modelUsed: ModelId = MODELS.GROQ_GPT_OSS_20B;
        let usage: LlmUsage = {
          inputTokens: 0,
          cachedTokens: 0,
          thoughtTokens: 0,
          outputTokens: 0,
        };

        for await (const event of fastLlm.streamInteraction({
          systemInstruction,
          input: turns,
          statelessFallbackInput: turns,
          thinkingLevel: FORCED_THINKING_LEVEL,
          maxOutputTokens: FAST_MODE_MAX_OUTPUT_TOKENS,
          customApiKey: effective.customGroqApiKey ?? undefined,
          safetySettings: getSafetySettings(allowGemmaFallback),
        })) {
          if (event.type === 'text_delta') {
            emittedAnyText = true;
            accumulatedText += event.text;
            await streamHandle.update(accumulatedText);
          } else if (event.type === 'completed') {
            if (!accumulatedText && event.result.text) {
              emittedAnyText = true;
              accumulatedText = event.result.text;
            }
            modelUsed = event.result.modelUsed;
            usage = event.result.usage;
          } else if (event.type === 'error') {
            throw new Error(event.message || 'Fast mode stream error');
          }
        }

        const quota = await this.deps.quotaService.checkAndConsume(
          message.authorId,
          message.guildId,
          effective.dailyGuildLimit,
        );
        if (!quota.allowed) {
          quotaExceeded = true;
          if (quota.shouldNotify) {
            const scopeLabel = quota.exceededScope === 'guild' ? "This server's" : 'Your';
            const limit =
              quota.exceededScope === 'guild'
                ? (quota.guildLimit ?? LIMITS.QUOTA.GUILD_DAILY_MESSAGES)
                : quota.userLimit;
            await this.deps.transport.sendNotice(
              message.channelId,
              message.messageId,
              `${scopeLabel} daily limit of ${limit.toLocaleString('en-US')} messages has been reached. Resets at 00:00 UTC (in ${quota.resetCountdown}).`,
              true,
            );
          }
          return;
        }

        const finalOutput = accumulatedText.trim() || 'Done.';
        await streamHandle.finalize(finalOutput, {
          format: effective.responseFormat,
          citations: [],
          sideEffects: createEmptySideEffects(),
        });

        postReplyWork = async () => {
          const now = new Date();
          const userRecord: ConversationMessage = {
            role: 'user',
            content: truncateText(userBody, LIMITS.CONTEXT.MAX_CHARS_PER_MESSAGE),
            authorId: message.authorId,
            authorName: message.authorName,
            messageId: message.messageId,
            timestamp: new Date(message.timestampIso),
          };
          const modelRecord: ConversationMessage = {
            role: 'model',
            content: truncateText(finalOutput, LIMITS.CONTEXT.MAX_CHARS_PER_MESSAGE),
            timestamp: now,
          };

          await this.deps.conversationRepo.append(
            convKey,
            [userRecord, modelRecord],
            LIMITS.CONTEXT.MAX_RECENT_MESSAGES,
          );

          this.deps.budgetGuard.recordUsage({
            model: modelUsed,
            userId: message.authorId,
            guildId: message.guildId,
            usage,
            decisionTokens: 0,
          });
        };
      });

      if (quotaExceeded) return true;

      if (postReplyWork) {
        if (this.deps.postReplyQueue) {
          this.deps.postReplyQueue.enqueue(`post-reply:${message.messageId}`, postReplyWork);
        } else {
          await (postReplyWork as () => Promise<void>)();
        }
      }
      return true;
    } catch (err) {
      // Only owner servers / owner user IDs may fall through to the full Gemma chat pipeline.
      if (allowGemmaFallback && !emittedAnyText && !isSafetyError(err)) {
        return false;
      }
      if (isSafetyError(err)) {
        await streamHandle.fail("I can't help with that request.");
        return true;
      }
      logger.error(
        { err, messageId: message.messageId, guildId: message.guildId },
        'Failed to process fast-mode message turn',
      );
      await streamHandle.fail(
        toSafeUserError(err, 'Something went wrong on my end — try again in a moment.'),
      );
      return true;
    } finally {
      streamHandle.stopTyping();
    }
  }
}
