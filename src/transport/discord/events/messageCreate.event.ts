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
}

export function registerMessageCreateEvent(
  client: Client,
  deps: MessageCreateDeps,
): void {
  client.on(Events.MessageCreate, (message: Message) => {
    void handleIncomingMessage(client, message, deps);
  });
}

async function handleIncomingMessage(
  client: Client,
  message: Message,
  deps: MessageCreateDeps,
): Promise<void> {
  if (message.author.bot || message.system) return;

  const botId = client.user?.id;
  const isDm = !message.guildId;
  const isMentioned = Boolean(botId && message.mentions.users.has(botId));

  let isReplyToBot = false;
  if (!isDm && !isMentioned && message.reference?.messageId) {
    const refMsg = await message.fetchReference().catch(() => null);
    isReplyToBot = Boolean(botId && refMsg?.author.id === botId);
  }

  let shouldRespond = isDm || isMentioned || isReplyToBot;

  if (!shouldRespond && message.guildId) {
    const [effective, isContinuousChannel] = await Promise.all([
      deps.settingsService.resolveEffectiveSettings(message.author.id, message.guildId),
      deps.settingsService.isContinuousChannel(message.guildId, message.channelId),
    ]);
    shouldRespond = isContinuousChannel && effective.continuousReply;
  }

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
