import { LIMITS } from '../../config/limits.config.js';
import { MODELS } from '../../config/models.config.js';
import {
  BudgetExceededError,
  RateLimitError,
  SafetyBlockedError,
  isSafetyError,
} from '../../shared/errors.js';
import { logger } from '../../shared/logger.js';
import { truncateText } from '../../shared/text.helpers.js';
import type { ToolLoopOrchestrator } from '../agent/tool-loop.orchestrator.js';
import type { MediaRouterService } from '../conversation/media-router.service.js';
import type { PromptAssembler } from '../conversation/prompt-assembler.js';
import type { IFileSearchPort } from '../ports/files.port.js';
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

export interface MessageOrchestratorDeps {
  systemPrompt: string;
  ownerGuildId: string;
  enableGoogleSearch: boolean;
  enableFileSearch: boolean;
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
  fileSearch?: IFileSearchPort;
}

export function buildConversationKey(guildId: string | null, channelId: string, userId: string): string {
  return guildId ? `guild:${guildId}:channel:${channelId}` : `dm:${userId}`;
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

    // Merge rapid-fire consecutive messages from the same user into one coherent turn
    const merged: NormalizedMessage = {
      ...primary,
      content: messages.map((m) => m.content).filter(Boolean).join('\n'),
      cleanContent: messages.map((m) => m.cleanContent).filter(Boolean).join('\n'),
      media: messages.flatMap((m) => m.media),
      forwards: messages.flatMap((m) => m.forwards),
      detectedUrls: Array.from(new Set(messages.flatMap((m) => m.detectedUrls))),
      mediaWarnings: messages.flatMap((m) => m.mediaWarnings),
    };
    await this.handleMessage(merged);
  }

  async handleMessage(message: NormalizedMessage): Promise<void> {
    // 1. Idempotency guard
    const acquired = await this.deps.idempotencyRepo.tryAcquire(message.messageId);
    if (!acquired) return;

    // 2. Settings & channel gate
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

    // 3. Budget circuit breaker
    try {
      this.deps.budgetGuard.assertWithinBudget();
    } catch (err) {
      if (err instanceof BudgetExceededError) {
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

    // 4. Burst rate limiter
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

    // 5. Daily 1,000/day UTC quota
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

    // 6. Start streaming reply handle (with 90s max typing watchdog)
    const streamHandle = await this.deps.transport.startStreamReply(
      message,
      effective.responseFormat,
    );

    try {
      await this.deps.rateLimiter.withLlmSlot(async () => {
        // 7. Owner-Server multimodal routing
        const mediaResult = await this.deps.mediaRouter.routeMedia(message);

        // 8. Decision 1 front-door triage (severe safety, prompt injection, thinking level, web/url)
        const triage = await this.deps.triageService.evaluate({
          userMessage: message.cleanContent,
          hasMedia: mediaResult.parts.length > 0,
          hasUrls: message.detectedUrls.length > 0,
          hasForwardedContent: message.forwards.length > 0,
          guildId: message.guildId,
          isOwnerGuild: message.isOwnerGuild,
        });

        if (triage.isSevereViolation) {
          throw new SafetyBlockedError(
            'decision_severe_violation',
            triage.reason ?? 'Blocked by Decision 1 severe safety filter',
          );
        }

        if (triage.isPromptInjection) {
          throw new SafetyBlockedError(
            'decision_prompt_injection',
            'Blocked prompt injection attempt',
          );
        }

        // 9. Load latest 10 messages + optional Owner-Server File Search in parallel
        const convKey = buildConversationKey(
          message.guildId,
          message.channelId,
          message.authorId,
        );

        const [recentMessages, fileSearchChunks] = await Promise.all([
          this.deps.conversationRepo.getRecent(convKey, LIMITS.CONTEXT.MAX_RECENT_MESSAGES),
          this.deps.enableFileSearch &&
          message.isOwnerGuild &&
          this.deps.fileSearch &&
          this.deps.fileSearchStoreName &&
          message.cleanContent.length > 0
            ? this.deps.fileSearch
                .search(message.cleanContent, this.deps.fileSearchStoreName, 3)
                .catch(() => [])
            : Promise.resolve([]),
        ]);

        // 10. Static-first prompt assembly
        const initialInput = this.deps.promptAssembler.assemble({
          recentMessages,
          currentMessage: message,
          mediaParts: mediaResult.parts,
          fileSearchChunks,
          userTimezone: effective.timezone,
        });

        // 11. Run Hydrogen streaming + tool loop
        const loopResult = await this.deps.toolLoop.run({
          systemInstruction: this.deps.systemPrompt,
          initialInput,
          thinkingLevel: triage.thinkingLevel,
          enableUrlContext: triage.needsUrlContext || message.detectedUrls.length > 0,
          enableGoogleSearch: this.deps.enableGoogleSearch && triage.needsGoogleSearch,
          fileSearchStoreName:
            this.deps.enableFileSearch && message.isOwnerGuild
              ? this.deps.fileSearchStoreName
              : undefined,
          streamHandle,
          toolContext: {
            userId: message.authorId,
            timezone: effective.timezone,
            currentMessage: message,
            recentMessages,
          },
        });

        const warningBanner =
          mediaResult.warnings.length > 0
            ? `\n\n-# ${mediaResult.warnings.join(' ')}`
            : '';
        const finalOutput = `${loopResult.finalText || 'Done.'}${warningBanner}`;

        await streamHandle.finalize(finalOutput, {
          format: effective.responseFormat,
          citations: loopResult.citations,
        });

        // 12. Persist turn to 10-message sliding window ($slice: -10)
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

        // 13. Record cost & token telemetry
        this.deps.budgetGuard.recordUsage({
          model: MODELS.PRIMARY,
          userId: message.authorId,
          guildId: message.guildId,
          usage: loopResult.totalUsage,
          decisionTokens: triage.decisionTokens,
        });
      });
    } catch (err) {
      if (isSafetyError(err)) {
        await streamHandle.fail(
          "I can't help with that request because it triggered a safety filter.",
        );
        return;
      }
      logger.error(
        { err, messageId: message.messageId, guildId: message.guildId },
        'Failed to process message turn',
      );
      await streamHandle.fail(
        'Something went wrong while generating a reply. Please try again in a moment.',
      );
    } finally {
      streamHandle.stopTyping();
    }
  }
}
