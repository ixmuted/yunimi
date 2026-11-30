import { Events, type Client, type Message } from 'discord.js';
import type { UserQueueService } from '../../../core/pipeline/user-queue.service.js';
import type { EffectiveSettingsService } from '../../../core/settings/effective-settings.service.js';
import { logger } from '../../../shared/logger.js';
import type { DiscordMessageNormalizer } from '../ingestion/message-normalizer.js';
import type { DiscordStreamPresenter } from '../presenters/stream-presenter.js';

export interface MessageCreateDeps {
  normalizer: DiscordMessageNormalizer;
  settingsService: EffectiveSettingsService;
  userQueue: UserQueueService;
  presenter: DiscordStreamPresenter;
  /** Optional synchronous rate-limit pre-check to shed event-storm traffic before normalization. */
  isUserRateLimited?: (userId: string) => boolean;
}

export function registerMessageCreateEvent(
  client: Client,
  deps: MessageCreateDeps,
): void {
  client.on(Events.MessageCreate, (message: Message) => {
    // Synchronous fast-path reject BEFORE allocating any Promises or normalized objects
    if (message.author.bot || message.system) return;
    if (message.content.startsWith('!')) return;
    if (deps.isUserRateLimited?.(message.author.id)) return;
    void handleIncomingMessage(client, message, deps);
  });
}

async function handleIncomingMessage(
  client: Client,
  message: Message,
  deps: MessageCreateDeps,
): Promise<void> {
  const botId = client.user?.id;
  const isDm = !message.guildId;
  const isMentioned = Boolean(botId && message.mentions.users.has(botId));

  // Check server allowed-channels gate first (matching Lumin's channel restriction behavior)
  let effective: Awaited<ReturnType<EffectiveSettingsService['resolveEffectiveSettings']>> | null =
    null;
  if (message.guildId) {
    effective = await deps.settingsService.resolveEffectiveSettings(
      message.author.id,
      message.guildId,
    );
    if (
      effective.allowedChannels.length > 0 &&
      !effective.allowedChannels.includes(message.channelId)
    ) {
      return;
    }
  }

  let isReplyToBot = false;
  if (!isDm && !isMentioned && message.reference?.messageId) {
    const refMsg = await message.fetchReference().catch(() => null);
    isReplyToBot = Boolean(botId && refMsg?.author.id === botId);
  }

  // Lumin-style OR logic: respond if DM, @mention, reply to bot, channel continuous-reply, OR user continuous-reply
  const isContinuousChannel = Boolean(
    message.guildId && effective?.continuousChannels.includes(message.channelId),
  );
  const isUserContinuous = Boolean(effective?.continuousReply);

  const shouldRespond =
    isDm || isMentioned || isReplyToBot || isContinuousChannel || isUserContinuous;

  if (!shouldRespond) return;

  try {
    const { normalized, isTextOnlyMediaBlocked } = await deps.normalizer.normalize(
      message,
      botId,
      isMentioned || isReplyToBot || isDm,
    );

    if (isTextOnlyMediaBlocked) {
      await deps.presenter.sendNotice(
        message.channelId,
        message.id,
        'Images, videos, audio, and files are only supported on the Owner Server. Send a text message here and I can help right away.',
        false,
      );
      return;
    }

    const queued = deps.userQueue.enqueue(normalized);
    if (!queued.accepted) {
      await deps.presenter.sendNotice(
        message.channelId,
        message.id,
        'You already have 5 messages queued — wait a moment for Yunimi to finish replying.',
        true,
      );
    }
  } catch (err) {
    logger.error({ err, messageId: message.id }, 'Failed in messageCreate handler');
  }
}
