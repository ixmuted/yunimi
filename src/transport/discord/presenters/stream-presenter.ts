import {
  MessageFlags,
  type Client,
  type Message,
  type SendableChannels,
} from 'discord.js';
import { LIMITS } from '../../../config/limits.config.js';
import type { ResponseFormat } from '../../../core/ports/storage.port.js';
import type {
  ITransportPort,
  NormalizedMessage,
  StreamFinalizeOptions,
  StreamReplyHandle,
} from '../../../core/ports/transport.port.js';
import { logger } from '../../../shared/logger.js';
import { chunkDiscordText, truncateText } from '../../../shared/text.helpers.js';
import { buildErrorCard, buildV2ResponseCard } from '../../../shared/ui.helpers.js';
import { formatCitationsBlock } from './citation-presenter.js';

interface ActiveTypingEntry {
  interval: NodeJS.Timeout;
  watchdog: NodeJS.Timeout;
  startedAt: number;
}

export class TypingManager {
  private readonly active = new Map<string, ActiveTypingEntry>();

  start(key: string, channel: SendableChannels): void {
    this.stop(key);
    const sendTyping = () => {
      void channel.sendTyping().catch(() => undefined);
    };
    sendTyping();

    const interval = setInterval(sendTyping, LIMITS.STREAMING.TYPING_REFRESH_MS);
    interval.unref();

    const watchdog = setTimeout(() => {
      this.stop(key);
    }, LIMITS.STREAMING.TYPING_MAX_MS);
    watchdog.unref();

    this.active.set(key, { interval, watchdog, startedAt: Date.now() });
  }

  stop(key: string): void {
    const entry = this.active.get(key);
    if (!entry) return;
    clearInterval(entry.interval);
    clearTimeout(entry.watchdog);
    this.active.delete(key);
  }

  sweepStale(maxAgeMs: number = LIMITS.STREAMING.TYPING_MAX_MS): number {
    const now = Date.now();
    let stopped = 0;
    for (const [key, entry] of this.active.entries()) {
      if (now - entry.startedAt >= maxAgeMs) {
        this.stop(key);
        stopped += 1;
      }
    }
    return stopped;
  }

  stopAll(): void {
    for (const key of Array.from(this.active.keys())) {
      this.stop(key);
    }
  }

  get activeCount(): number {
    return this.active.size;
  }
}

export class DiscordStreamPresenter implements ITransportPort {
  public readonly typingManager = new TypingManager();

  constructor(private readonly client: Client) {}

  private async getSendableChannel(channelId: string): Promise<SendableChannels | null> {
    const ch =
      this.client.channels.cache.get(channelId) ??
      (await this.client.channels.fetch(channelId).catch(() => null));
    if (!ch || !ch.isSendable()) return null;
    return ch;
  }

  async sendNotice(
    channelId: string,
    replyToMessageId: string | undefined,
    content: string,
    isError = false,
  ): Promise<void> {
    const channel = await this.getSendableChannel(channelId);
    if (!channel) return;

    try {
      const payload = isError
        ? {
            flags: MessageFlags.IsComponentsV2 as const,
            components: [buildErrorCard(content)],
            reply: replyToMessageId
              ? { messageReference: replyToMessageId, failIfNotExists: false }
              : undefined,
          }
        : {
            content: truncateText(content, LIMITS.STREAMING.DISCORD_MAX_MESSAGE_LENGTH),
            reply: replyToMessageId
              ? { messageReference: replyToMessageId, failIfNotExists: false }
              : undefined,
          };

      await channel.send(payload);
    } catch (err) {
      logger.warn({ err, channelId }, 'Failed to send Discord notice');
    }
  }

  async startStreamReply(
    message: NormalizedMessage,
    initialFormat: ResponseFormat,
  ): Promise<StreamReplyHandle> {
    const channel = await this.getSendableChannel(message.channelId);
    const typingKey = `${message.channelId}:${message.messageId}`;
    if (channel) {
      this.typingManager.start(typingKey, channel);
    }

    let sentMessage: Message | null = null;
    let lastEditAt = 0;
    let lastRendered = '';

    const editOrSendText = async (text: string): Promise<void> => {
      if (!channel) return;
      const preview = truncateText(text, LIMITS.STREAMING.DISCORD_MAX_MESSAGE_LENGTH);
      if (preview === lastRendered) return;

      if (!sentMessage) {
        sentMessage = await channel.send({
          content: preview,
          reply: { messageReference: message.messageId, failIfNotExists: false },
          allowedMentions: { repliedUser: false },
        });
      } else {
        await sentMessage.edit({ content: preview });
      }
      lastRendered = preview;
      lastEditAt = Date.now();
    };

    return {
      update: async (content: string) => {
        if (!channel || !content.trim()) return;
        const now = Date.now();
        if (now - lastEditAt < LIMITS.STREAMING.EDIT_THROTTLE_MS) return;
        try {
          await editOrSendText(`${content} ▌`);
        } catch (err) {
          logger.debug({ err }, 'Throttled stream edit skipped');
        }
      },

      finalize: async (content: string, options?: StreamFinalizeOptions) => {
        this.typingManager.stop(typingKey);
        if (!channel) return;

        const format = options?.format ?? initialFormat;
        const fullText = `${content.trim()}${formatCitationsBlock(options?.citations)}`;

        try {
          if (format === 'v2_card') {
            const card = buildV2ResponseCard(fullText, options?.footerText);
            if (sentMessage) {
              // Cannot convert a plain text message into IsComponentsV2 in-place if flags differ;
              // delete preview and send clean V2 card.
              await sentMessage.delete().catch(() => undefined);
            }
            await channel.send({
              flags: MessageFlags.IsComponentsV2,
              components: [card],
              reply: { messageReference: message.messageId, failIfNotExists: false },
              allowedMentions: { repliedUser: false },
            });
            return;
          }

          const chunks = chunkDiscordText(
            fullText,
            LIMITS.STREAMING.DISCORD_MAX_MESSAGE_LENGTH,
          );
          if (chunks.length === 0) return;

          const [first, ...rest] = chunks;
          if (first) {
            if (!sentMessage) {
              sentMessage = await channel.send({
                content: first,
                reply: { messageReference: message.messageId, failIfNotExists: false },
                allowedMentions: { repliedUser: false },
              });
            } else {
              await sentMessage.edit({ content: first });
            }
          }

          for (const extra of rest) {
            await channel.send({
              content: extra,
              allowedMentions: { parse: [] },
            });
          }
        } catch (err) {
          logger.warn({ err, channelId: message.channelId }, 'Failed to finalize Discord reply');
        }
      },

      fail: async (errMsg: string) => {
        this.typingManager.stop(typingKey);
        if (!channel) return;
        try {
          if (sentMessage) {
            await sentMessage.edit({ content: `⚠️ ${errMsg}` });
          } else {
            await channel.send({
              flags: MessageFlags.IsComponentsV2,
              components: [buildErrorCard(errMsg)],
              reply: { messageReference: message.messageId, failIfNotExists: false },
            });
          }
        } catch (err) {
          logger.warn({ err }, 'Failed to send error reply');
        }
      },

      stopTyping: () => {
        this.typingManager.stop(typingKey);
      },
    };
  }
}
