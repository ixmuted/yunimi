import {
  EmbedBuilder,
  MessageFlags,
  type ChatInputCommandInteraction,
  type Client,
  type Message,
  type SendableChannels,
} from 'discord.js';
import { LIMITS } from '../../../config/limits.config.js';
import type { LastBotMessageRecord } from '../../../core/agent/tools/tool.types.js';
import type { ResponseFormat } from '../../../core/ports/storage.port.js';
import type {
  ITransportPort,
  NormalizedMessage,
  StreamFinalizeOptions,
  StreamReplyHandle,
} from '../../../core/ports/transport.port.js';
import { logger } from '../../../shared/logger.js';
import { LruCache } from '../../../shared/lru-cache.js';
import { chunkDiscordText, truncateText } from '../../../shared/text.helpers.js';
import { YUNIMI_ACCENT_COLOR, buildErrorCard, buildV2ResponseCard } from '../../../shared/ui.helpers.js';
import {
  resolveOutgoingUserMentions,
  type MentionUserCandidate,
} from '../ingestion/mention.resolver.js';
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
  private readonly lastBotMessages = new LruCache<string, LastBotMessageRecord>(
    LIMITS.TOOLS.LAST_BOT_MSG_MAX_ENTRIES,
    LIMITS.TOOLS.LAST_BOT_MSG_TTL_MS,
  );
  private readonly boundInteractions = new Map<
    string,
    { interaction: ChatInputCommandInteraction; boundAt: number }
  >();

  constructor(private readonly client: Client) {}

  bindInteraction(interaction: ChatInputCommandInteraction): void {
    this.boundInteractions.set(interaction.id, { interaction, boundAt: Date.now() });
  }

  unbindInteraction(interactionId: string): void {
    this.boundInteractions.delete(interactionId);
  }

  sweepBoundInteractions(maxAgeMs = 15 * 60_000): number {
    const cutoff = Date.now() - maxAgeMs;
    let removed = 0;
    for (const [id, entry] of this.boundInteractions.entries()) {
      if (entry.boundAt <= cutoff) {
        this.boundInteractions.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  getLastBotMessage(channelId: string): LastBotMessageRecord | undefined {
    return this.lastBotMessages.get(channelId);
  }

  sweepLastBotMessages(): number {
    return this.lastBotMessages.sweepExpired();
  }

  clearLastBotMessages(): void {
    this.lastBotMessages.clear();
  }

  get lastBotMessageCacheSize(): number {
    return this.lastBotMessages.size;
  }

  private recordBotMessage(channelId: string, messageId: string, requesterUserId: string): void {
    this.lastBotMessages.set(channelId, {
      messageId,
      channelId,
      requesterUserId,
      createdAt: Date.now(),
    });
  }

  private async getSendableChannel(channelId: string): Promise<SendableChannels | null> {
    const ch =
      this.client.channels.cache.get(channelId) ??
      (await this.client.channels.fetch(channelId).catch(() => null));
    if (!ch || !ch.isSendable()) return null;
    return ch;
  }

  /**
   * Attach a Discord reply reference (reply arrow) only when another message has
   * been posted in the channel after the target message (`channel.lastMessageId !== messageId`).
   */
  private buildReplyOption(
    channel: SendableChannels,
    messageId: string | undefined,
  ): { messageReference: string; failIfNotExists: false } | undefined {
    if (!messageId) return undefined;
    if (!('lastMessageId' in channel)) return undefined;
    const lastId = channel.lastMessageId;
    if (!lastId || lastId === messageId) return undefined;
    return { messageReference: messageId, failIfNotExists: false };
  }

  async sendNotice(
    channelId: string,
    replyToMessageId: string | undefined,
    content: string,
    isError = false,
  ): Promise<void> {
    const bound = replyToMessageId ? this.boundInteractions.get(replyToMessageId)?.interaction : undefined;
    if (bound) {
      try {
        if (isError) {
          await bound.editReply({
            flags: MessageFlags.IsComponentsV2,
            components: [buildErrorCard(content)],
          });
        } else {
          await bound.editReply({
            content: truncateText(content, LIMITS.STREAMING.DISCORD_MAX_MESSAGE_LENGTH),
          });
        }
        return;
      } catch (err) {
        logger.warn({ err, channelId }, 'Failed to edit slash-command notice');
      }
    }

    const channel = await this.getSendableChannel(channelId);
    if (!channel) return;

    try {
      const replyOpt = this.buildReplyOption(channel, replyToMessageId);
      const payload = isError
        ? {
            flags: MessageFlags.IsComponentsV2 as const,
            components: [buildErrorCard(content)],
            ...(replyOpt ? { reply: replyOpt, allowedMentions: { parse: ['users'] as const, repliedUser: false } } : {}),
          }
        : {
            content: truncateText(content, LIMITS.STREAMING.DISCORD_MAX_MESSAGE_LENGTH),
            ...(replyOpt ? { reply: replyOpt, allowedMentions: { parse: ['users'] as const, repliedUser: false } } : {}),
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
    const boundInteraction = this.boundInteractions.get(message.messageId)?.interaction;
    const channel = await this.getSendableChannel(message.channelId);
    const typingKey = `${message.channelId}:${message.messageId}`;
    if (channel && !boundInteraction) {
      this.typingManager.start(typingKey, channel);
    }

    let sentMessage: Message | null = null;
    let lastEditAt = 0;
    let lastRendered = '';

    const editOrSendText = async (text: string): Promise<void> => {
      const preview = truncateText(text, LIMITS.STREAMING.DISCORD_MAX_MESSAGE_LENGTH);
      if (preview === lastRendered) return;

      if (boundInteraction) {
        await boundInteraction.editReply({ content: preview });
      } else {
        if (!channel) return;
        if (!sentMessage) {
          const replyOpt = this.buildReplyOption(channel, message.messageId);
          sentMessage = await channel.send({
            content: preview,
            ...(replyOpt ? { reply: replyOpt, allowedMentions: { parse: ['users'] as const, repliedUser: false } } : {}),
          });
        } else {
          await sentMessage.edit({ content: preview });
        }
      }
      lastRendered = preview;
      lastEditAt = Date.now();
    };

    const flushSideEffects = async (
      sideEffects: StreamFinalizeOptions['sideEffects'],
    ): Promise<void> => {
      if (!channel || !sideEffects) return;

      const embeds: EmbedBuilder[] = [];
      for (const gif of sideEffects.pendingGifs.slice(0, 3)) {
        const eb = new EmbedBuilder().setColor(YUNIMI_ACCENT_COLOR).setImage(gif.url);
        if (gif.title) eb.setFooter({ text: gif.title.slice(0, 100) });
        embeds.push(eb);
      }
      for (const meme of sideEffects.pendingMemes.slice(0, 3)) {
        const eb = new EmbedBuilder()
          .setColor(YUNIMI_ACCENT_COLOR)
          .setTitle(meme.title.slice(0, 200))
          .setImage(meme.url)
          .setFooter({ text: `r/${meme.subreddit}` });
        if (meme.postLink) eb.setURL(meme.postLink);
        embeds.push(eb);
      }

      if (embeds.length > 0) {
        await channel
          .send({ embeds, allowedMentions: { parse: [] } })
          .catch((err) => logger.warn({ err }, 'Failed to flush media side-effect embeds'));
      }

      if (sideEffects.pendingStickers.length > 0) {
        await channel
          .send({
            stickers: sideEffects.pendingStickers.slice(0, 3),
            allowedMentions: { parse: [] },
          })
          .catch((err) => logger.warn({ err }, 'Failed to flush sticker side effects'));
      }
    };

    return {
      // Keep typing indicator / deferred thinking active and send ONE clean message in finalize()
      // so Discord never stamps "(edited)" on every reply and REST rate limits stay low.
      update: async (_content: string) => {
        void editOrSendText;
        void lastEditAt;
        void lastRendered;
      },

      finalize: async (content: string, options?: StreamFinalizeOptions) => {
        this.typingManager.stop(typingKey);
        if (!channel && !boundInteraction) return;

        // Clean abort (e.g., ignore_user or delete_bot_message)
        if (options?.sideEffects?.abortReply) {
          if (boundInteraction) {
            await boundInteraction.deleteReply().catch(() => undefined);
          } else if (sentMessage) {
            await sentMessage.delete().catch(() => undefined);
          }
          return;
        }

        const format = options?.format ?? initialFormat;
        const mentionCandidates: MentionUserCandidate[] = [
          {
            id: message.authorId,
            username: message.authorUsername,
            displayName: message.authorName,
            nickname: message.authorNickname,
            globalName: message.authorGlobalName,
          },
          ...(message.replyContext
            ? [
                {
                  id: message.replyContext.authorId,
                  username: message.replyContext.authorUsername,
                  displayName: message.replyContext.authorName,
                  nickname: message.replyContext.authorNickname,
                  globalName: message.replyContext.authorGlobalName,
                },
              ]
            : []),
          ...(message.mentionedUsers ?? []),
        ];
        if (channel && 'guild' in channel && channel.guild) {
          for (const member of channel.guild.members.cache.values()) {
            mentionCandidates.push({
              id: member.id,
              username: member.user.username,
              displayName: member.displayName,
              nickname: member.nickname,
              globalName: member.user.globalName,
            });
          }
        }
        const resolvedContent = resolveOutgoingUserMentions(content.trim(), mentionCandidates);
        const fullText = `${resolvedContent}${formatCitationsBlock(options?.citations)}`;

        try {
          if (format === 'v2_card') {
            const card = buildV2ResponseCard(fullText, options?.footerText);
            if (boundInteraction) {
              const v2Sent = await boundInteraction.editReply({
                content: null,
                flags: MessageFlags.IsComponentsV2,
                components: [card],
              });
              this.recordBotMessage(message.channelId, v2Sent.id, message.authorId);
              await flushSideEffects(options?.sideEffects);
              return;
            }
            if (sentMessage) {
              await sentMessage.delete().catch(() => undefined);
            }
            if (!channel) return;
            const replyOpt = this.buildReplyOption(channel, message.messageId);
            const v2Sent = await channel.send({
              flags: MessageFlags.IsComponentsV2,
              components: [card],
              ...(replyOpt ? { reply: replyOpt, allowedMentions: { parse: ['users'] as const, repliedUser: false } } : {}),
            });
            this.recordBotMessage(message.channelId, v2Sent.id, message.authorId);
            await flushSideEffects(options?.sideEffects);
            return;
          }

          const chunks = chunkDiscordText(
            fullText,
            LIMITS.STREAMING.DISCORD_MAX_MESSAGE_LENGTH,
          );
          if (chunks.length > 0) {
            const [first, ...rest] = chunks;
            if (first) {
              if (boundInteraction) {
                const edited = await boundInteraction.editReply({ content: first });
                this.recordBotMessage(message.channelId, edited.id, message.authorId);
              } else if (channel) {
                if (!sentMessage) {
                  const replyOpt = this.buildReplyOption(channel, message.messageId);
                  sentMessage = await channel.send({
                    content: first,
                    ...(replyOpt ? { reply: replyOpt, allowedMentions: { parse: ['users'] as const, repliedUser: false } } : {}),
                  });
                } else {
                  await sentMessage.edit({ content: first });
                }
                this.recordBotMessage(message.channelId, sentMessage.id, message.authorId);
              }
            }

            for (const extra of rest) {
              if (boundInteraction) {
                const extraMsg = await boundInteraction.followUp({
                  content: extra,
                  allowedMentions: { parse: ['users'] as const },
                });
                this.recordBotMessage(message.channelId, extraMsg.id, message.authorId);
              } else if (channel) {
                const extraMsg = await channel.send({
                  content: extra,
                  allowedMentions: { parse: ['users'] as const },
                });
                this.recordBotMessage(message.channelId, extraMsg.id, message.authorId);
              }
            }
          }

          await flushSideEffects(options?.sideEffects);
        } catch (err) {
          logger.warn({ err, channelId: message.channelId }, 'Failed to finalize Discord reply');
        }
      },

      fail: async (errMsg: string) => {
        this.typingManager.stop(typingKey);
        if (!channel && !boundInteraction) return;
        try {
          if (boundInteraction) {
            await boundInteraction.editReply({
              content: null,
              flags: MessageFlags.IsComponentsV2,
              components: [buildErrorCard(errMsg)],
            });
          } else if (sentMessage) {
            await sentMessage.edit({ content: `⚠️ ${errMsg}` });
          } else if (channel) {
            const replyOpt = this.buildReplyOption(channel, message.messageId);
            await channel.send({
              flags: MessageFlags.IsComponentsV2,
              components: [buildErrorCard(errMsg)],
              ...(replyOpt ? { reply: replyOpt, allowedMentions: { parse: ['users'] as const, repliedUser: false } } : {}),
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
