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

  // Check cached server settings first (1 cached doc per guild) before touching per-user records
  let isContinuousChannel = false;
  if (message.guildId) {
    const guildSettings = await deps.settingsService.getGuildSettings(message.guildId);
    if (
      guildSettings.allowedChannels.length > 0 &&
      !guildSettings.allowedChannels.includes(message.channelId)
    ) {
      return;
    }
    isContinuousChannel = guildSettings.continuousChannels.includes(message.channelId);
  }

  let refMsg: Message | null = null;
  let isReplyToBot = false;
  if (!isDm && !isMentioned && !isContinuousChannel && message.reference?.messageId) {
    refMsg = await message.fetchReference().catch(() => null);
    isReplyToBot = Boolean(botId && refMsg?.author.id === botId);
  }

  // Lumin-style OR logic: only query user settings when not already triggered by DM, mention, reply, or channel auto-reply
  let shouldRespond = isDm || isMentioned || isReplyToBot || isContinuousChannel;
  if (!shouldRespond && message.guildId) {
    const userSettings = await deps.settingsService.getUserSettings(message.author.id);
    shouldRespond = Boolean(userSettings.continuousReply);
  }

  if (!shouldRespond) return;

  try {
    const { normalized, isTextOnlyMediaBlocked } = await deps.normalizer.normalize(
      message,
      botId,
      isMentioned || isReplyToBot || isDm,
      refMsg,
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
