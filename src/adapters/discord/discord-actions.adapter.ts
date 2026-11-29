import {
  ChannelFlags,
  ChannelType,
  DiscordAPIError,
  MessageFlags,
  PermissionFlagsBits,
  PollLayoutType,
  RESTJSONErrorCodes,
  type Client,
  type GuildBasedChannel,
  type TextBasedChannel,
} from 'discord.js';
import { LIMITS } from '../../config/limits.config.js';
import type {
  ActionResult,
  AutoArchiveMinutes,
  ChannelInfoSnapshot,
  CreatePollOptions,
  CreateThreadOptions,
  IDiscordActionsPort,
  ServerEmojiEntry,
  ServerInfoSnapshot,
  ServerStickerEntry,
  TranscriptMessage,
  UserProfileSnapshot,
} from '../../core/ports/discord-actions.port.js';

const VALID_ARCHIVE_DURATIONS = new Set<number>([60, 1440, 4320, 10080]);
const MAX_ROLES_RETURNED = 20;

export class DiscordActionsAdapter implements IDiscordActionsPort {
  constructor(private readonly client: Client) {}

  private getBotId(): string | null {
    return this.client.user?.id ?? null;
  }

  private async fetchTextChannel(channelId: string): Promise<TextBasedChannel | null> {
    const ch =
      this.client.channels.cache.get(channelId) ??
      (await this.client.channels.fetch(channelId).catch(() => null));
    return ch && ch.isTextBased() ? ch : null;
  }

  private mapError(err: unknown, fallback: string): ActionResult<never> {
    if (err instanceof DiscordAPIError) {
      const code = Number(err.code);
      switch (code) {
        case RESTJSONErrorCodes.MaximumNumberOfPinsReachedForTheChannel:
          return { ok: false, error: 'Cannot pin: channel has reached the 50-pin limit.', discordCode: code };
        case RESTJSONErrorCodes.CannotSendMessagesToThisUser:
          return { ok: false, error: 'Cannot DM this user (DMs disabled or bot blocked).', discordCode: code };
        case RESTJSONErrorCodes.MissingPermissions:
        case RESTJSONErrorCodes.MissingAccess:
          return { ok: false, error: 'Bot lacks required Discord permissions for this action.', discordCode: code };
        case RESTJSONErrorCodes.UnknownEmoji:
          return { ok: false, error: 'Unknown or inaccessible emoji.', discordCode: code };
        case RESTJSONErrorCodes.UnknownMessage:
          return { ok: false, error: 'Target message no longer exists.', discordCode: code };
        case RESTJSONErrorCodes.UnknownMember:
          return { ok: false, error: 'User is not a member of this server.', discordCode: code };
        case RESTJSONErrorCodes.ThreadAlreadyCreatedForMessage:
          return { ok: false, error: 'A thread already exists on that message.', discordCode: code };
        case RESTJSONErrorCodes.MaximumNumberOfReactionsReached:
          return { ok: false, error: 'Message has reached the maximum of 20 reactions.', discordCode: code };
        case RESTJSONErrorCodes.ReactionWasBlocked:
          return { ok: false, error: 'Cannot react: user has blocked the bot.', discordCode: code };
        default:
          return { ok: false, error: `${fallback} (Discord ${code}).`, discordCode: code };
      }
    }
    return { ok: false, error: fallback };
  }

  async pinMessage(channelId: string, messageId: string): Promise<ActionResult<{ messageId: string }>> {
    try {
      const ch = await this.fetchTextChannel(channelId);
      if (!ch) return { ok: false, error: 'Channel not found or not text-based.' };

      const msg = await ch.messages.fetch({ message: messageId, cache: false });
      if (!msg.pinnable) return { ok: false, error: 'This message type cannot be pinned.' };

      await msg.pin();
      return { ok: true, data: { messageId: msg.id } };
    } catch (err) {
      return this.mapError(err, 'Failed to pin message');
    }
  }

  async createThread(
    channelId: string,
    opts: CreateThreadOptions,
  ): Promise<ActionResult<{ threadId: string; name: string }>> {
    const name = opts.name.trim().slice(0, 100);
    if (!name) return { ok: false, error: 'Thread name cannot be empty.' };

    const autoArchiveDuration: AutoArchiveMinutes = VALID_ARCHIVE_DURATIONS.has(
      opts.autoArchiveDuration ?? 1440,
    )
      ? (opts.autoArchiveDuration ?? 1440)
      : 1440;

    try {
      const ch =
        this.client.channels.cache.get(channelId) ?? (await this.client.channels.fetch(channelId));
      if (!ch || ch.isDMBased()) {
        return { ok: false, error: 'Threads can only be created in server channels.' };
      }
      if (ch.isThread()) {
        return { ok: false, error: 'Cannot create a thread inside an existing thread.' };
      }

      if (ch.type === ChannelType.GuildForum || ch.type === ChannelType.GuildMedia) {
        const content = (opts.starterContent?.trim() || name).slice(0, 2000);
        const appliedTags: string[] = [];
        if (ch.flags.has(ChannelFlags.RequireTag)) {
          const defaultTag = ch.availableTags.find((t) => !t.moderated) ?? ch.availableTags[0];
          if (!defaultTag) {
            return {
              ok: false,
              error: 'This forum requires a tag, but no usable tags are configured.',
            };
          }
          appliedTags.push(defaultTag.id);
        }
        const thread = await ch.threads.create({
          name,
          autoArchiveDuration,
          message: { content, allowedMentions: { parse: [] } },
          appliedTags,
        });
        return { ok: true, data: { threadId: thread.id, name: thread.name } };
      }

      if (ch.type === ChannelType.GuildText || ch.type === ChannelType.GuildAnnouncement) {
        if (opts.startMessageId) {
          const msg = await ch.messages.fetch({ message: opts.startMessageId, cache: false });
          if (msg.hasThread) {
            return { ok: false, error: 'A thread already exists on that message.' };
          }
          const thread = await msg.startThread({ name, autoArchiveDuration });
          return { ok: true, data: { threadId: thread.id, name: thread.name } };
        }

        if (ch.type === ChannelType.GuildAnnouncement) {
          return {
            ok: false,
            error: 'Announcement channels require a start_message_id to open a thread.',
          };
        }

        const thread = await ch.threads.create({
          name,
          autoArchiveDuration,
          type: ChannelType.PublicThread,
        });
        return { ok: true, data: { threadId: thread.id, name: thread.name } };
      }

      return { ok: false, error: 'This channel type does not support threads.' };
    } catch (err) {
      return this.mapError(err, 'Failed to create thread');
    }
  }

  async createPoll(
    channelId: string,
    opts: CreatePollOptions,
  ): Promise<ActionResult<{ messageId: string }>> {
    const question = opts.question.trim();
    if (!question || question.length > 300) {
      return { ok: false, error: 'Poll question must be 1–300 characters.' };
    }

    const answers = opts.answers.map((a) => a.trim()).filter(Boolean);
    if (answers.length < 2 || answers.length > 10) {
      return { ok: false, error: 'Polls must have between 2 and 10 non-empty options.' };
    }
    if (answers.some((a) => a.length > 55)) {
      return { ok: false, error: 'Each poll option must be 55 characters or fewer.' };
    }

    const duration = Math.trunc(opts.durationHours);
    if (!Number.isFinite(duration) || duration < 1 || duration > 168) {
      return { ok: false, error: 'Poll duration must be between 1 and 168 hours.' };
    }

    try {
      const ch = await this.fetchTextChannel(channelId);
      if (!ch || ch.isDMBased() || !ch.isSendable()) {
        return { ok: false, error: 'Polls can only be created in sendable server text channels.' };
      }

      const msg = await ch.send({
        poll: {
          question: { text: question },
          answers: answers.map((text) => ({ text })),
          duration,
          allowMultiselect: Boolean(opts.allowMultiselect),
          layoutType: PollLayoutType.Default,
        },
      });
      return { ok: true, data: { messageId: msg.id } };
    } catch (err) {
      return this.mapError(err, 'Failed to create poll');
    }
  }

  async sendDirectMessage(
    guildId: string,
    targetUserId: string,
    content: string,
  ): Promise<ActionResult<{ messageId: string }>> {
    const trimmed = content.trim();
    if (!trimmed || trimmed.length > 2000) {
      return { ok: false, error: 'DM content must be 1–2000 characters.' };
    }

    try {
      const guild =
        this.client.guilds.cache.get(guildId) ?? (await this.client.guilds.fetch(guildId));
      const member = await guild.members.fetch({ user: targetUserId, cache: false });
      if (member.user.bot) {
        return { ok: false, error: 'Cannot send DMs to bot accounts.' };
      }

      const msg = await member.user.send({
        content: trimmed,
        allowedMentions: { parse: [] },
      });
      return { ok: true, data: { messageId: msg.id } };
    } catch (err) {
      return this.mapError(err, 'Failed to send direct message');
    }
  }

  async sendChannelMessage(
    guildId: string,
    channelId: string,
    content: string,
    allowedChannels: ReadonlySet<string>,
  ): Promise<ActionResult<{ messageId: string }>> {
    if (allowedChannels.size > 0 && !allowedChannels.has(channelId)) {
      return { ok: false, error: 'Target channel is not in this server’s allowedChannels list.' };
    }

    const trimmed = content.trim();
    if (!trimmed || trimmed.length > 2000) {
      return { ok: false, error: 'Message content must be 1–2000 characters.' };
    }

    try {
      const ch = await this.fetchTextChannel(channelId);
      if (!ch || ch.isDMBased() || ch.guildId !== guildId || !ch.isSendable()) {
        return {
          ok: false,
          error: 'Target channel does not belong to this server or is not sendable.',
        };
      }

      const msg = await ch.send({
        content: trimmed,
        allowedMentions: { parse: ['users'] },
      });
      return { ok: true, data: { messageId: msg.id } };
    } catch (err) {
      return this.mapError(err, 'Failed to send channel message');
    }
  }

  async editBotMessage(
    channelId: string,
    messageId: string,
    newContent: string,
  ): Promise<ActionResult<{ messageId: string }>> {
    const botId = this.getBotId();
    if (!botId) return { ok: false, error: 'Bot client not ready.' };

    const trimmed = newContent.trim();
    if (!trimmed || trimmed.length > 2000) {
      return { ok: false, error: 'Edited content must be 1–2000 characters.' };
    }

    try {
      const ch = await this.fetchTextChannel(channelId);
      if (!ch) return { ok: false, error: 'Channel not found.' };

      const msg = await ch.messages.fetch({ message: messageId, cache: false });
      if (msg.author.id !== botId) {
        return { ok: false, error: 'Refused: target message was not authored by this bot.' };
      }
      if (msg.flags.has(MessageFlags.IsComponentsV2)) {
        return { ok: false, error: 'Cannot plain-text edit a Components V2 container message.' };
      }

      await msg.edit({ content: trimmed });
      return { ok: true, data: { messageId: msg.id } };
    } catch (err) {
      return this.mapError(err, 'Failed to edit bot message');
    }
  }

  async deleteBotMessage(
    channelId: string,
    messageId: string,
  ): Promise<ActionResult<{ messageId: string }>> {
    const botId = this.getBotId();
    if (!botId) return { ok: false, error: 'Bot client not ready.' };

    try {
      const ch = await this.fetchTextChannel(channelId);
      if (!ch) return { ok: false, error: 'Channel not found.' };

      const msg = await ch.messages.fetch({ message: messageId, cache: false });
      if (msg.author.id !== botId) {
        return { ok: false, error: 'Refused: target message was not authored by this bot.' };
      }

      await msg.delete();
      return { ok: true, data: { messageId: msg.id } };
    } catch (err) {
      return this.mapError(err, 'Failed to delete bot message');
    }
  }

  async addReaction(
    channelId: string,
    messageId: string,
    emoji: string,
  ): Promise<ActionResult<{ emoji: string }>> {
    const raw = emoji.trim();
    if (!raw) return { ok: false, error: 'Emoji cannot be empty.' };

    const customMatch = raw.match(/^<a?:[a-zA-Z0-9_]+:(\d{17,20})>$/);
    const identifier = customMatch ? customMatch[1]! : raw;

    try {
      const ch = await this.fetchTextChannel(channelId);
      if (!ch) return { ok: false, error: 'Channel not found.' };

      const msg = await ch.messages.fetch({ message: messageId, cache: false });
      await msg.react(identifier);
      return { ok: true, data: { emoji: raw } };
    } catch (err) {
      return this.mapError(err, 'Failed to add reaction');
    }
  }

  async getUserProfile(
    guildId: string,
    targetUserId: string,
  ): Promise<ActionResult<UserProfileSnapshot>> {
    try {
      const guild =
        this.client.guilds.cache.get(guildId) ?? (await this.client.guilds.fetch(guildId));
      const member = await guild.members.fetch({ user: targetUserId, cache: false });

      const roles: string[] = [];
      for (const role of member.roles.cache.values()) {
        if (role.id === guild.id) continue;
        roles.push(role.name);
        if (roles.length >= MAX_ROLES_RETURNED) break;
      }

      return {
        ok: true,
        data: {
          userId: member.id,
          username: member.user.username,
          displayName: member.displayName,
          isBot: member.user.bot,
          createdAt: member.user.createdAt.toISOString(),
          joinedAt: member.joinedAt?.toISOString() ?? null,
          roles,
          badges: member.user.flags?.toArray() ?? [],
          isBoosting: member.premiumSinceTimestamp !== null,
        },
      };
    } catch (err) {
      return this.mapError(err, 'Failed to fetch user profile');
    }
  }

  async getServerInfo(guildId: string): Promise<ActionResult<ServerInfoSnapshot>> {
    try {
      const guild =
        this.client.guilds.cache.get(guildId) ?? (await this.client.guilds.fetch(guildId));

      let textChannels = 0;
      let voiceChannels = 0;
      let forumChannels = 0;
      for (const ch of guild.channels.cache.values()) {
        if (ch.type === ChannelType.GuildText || ch.type === ChannelType.GuildAnnouncement) {
          textChannels += 1;
        } else if (ch.type === ChannelType.GuildVoice || ch.type === ChannelType.GuildStageVoice) {
          voiceChannels += 1;
        } else if (ch.type === ChannelType.GuildForum) {
          forumChannels += 1;
        }
      }

      return {
        ok: true,
        data: {
          guildId: guild.id,
          name: guild.name,
          ownerId: guild.ownerId,
          memberCount: guild.memberCount,
          boostTier: guild.premiumTier,
          boostCount: guild.premiumSubscriptionCount ?? 0,
          textChannels,
          voiceChannels,
          forumChannels,
          roleCount: guild.roles.cache.size,
          emojiCount: guild.emojis.cache.size,
          stickerCount: guild.stickers.cache.size,
          createdAt: guild.createdAt.toISOString(),
        },
      };
    } catch (err) {
      return this.mapError(err, 'Failed to fetch server info');
    }
  }

  async getChannelInfo(
    channelId: string,
    callerUserId: string,
  ): Promise<ActionResult<ChannelInfoSnapshot>> {
    const botId = this.getBotId();
    if (!botId) return { ok: false, error: 'Bot client not ready.' };

    try {
      const ch =
        this.client.channels.cache.get(channelId) ?? (await this.client.channels.fetch(channelId));
      if (!ch) return { ok: false, error: 'Channel not found or access denied.' };

      if (ch.isDMBased()) {
        if (ch.type === ChannelType.DM && ch.recipientId !== callerUserId) {
          return { ok: false, error: 'Channel not found or access denied.' };
        }
        return {
          ok: true,
          data: {
            channelId: ch.id,
            name: 'Direct Message',
            type: ChannelType[ch.type],
            topic: null,
            nsfw: false,
            parentName: null,
            rateLimitPerUser: 0,
            isThread: false,
            createdAt: ch.createdAt?.toISOString() ?? null,
          },
        };
      }

      const guildCh = ch as GuildBasedChannel;
      const botCanView =
        guildCh.permissionsFor(botId)?.has(PermissionFlagsBits.ViewChannel) ?? false;
      if (!botCanView) {
        return { ok: false, error: 'Channel not found or access denied.' };
      }

      const callerMember =
        guildCh.guild.members.cache.get(callerUserId) ??
        (await guildCh.guild.members
          .fetch({ user: callerUserId, cache: false })
          .catch(() => null));
      const callerCanView = callerMember
        ? (guildCh.permissionsFor(callerMember)?.has(PermissionFlagsBits.ViewChannel) ?? false)
        : false;

      if (!callerCanView) {
        return { ok: false, error: 'Channel not found or access denied.' };
      }

      return {
        ok: true,
        data: {
          channelId: guildCh.id,
          name: guildCh.name,
          type: ChannelType[guildCh.type],
          topic: 'topic' in guildCh ? (guildCh.topic ?? null) : null,
          nsfw: 'nsfw' in guildCh ? Boolean(guildCh.nsfw) : false,
          parentName: guildCh.parent?.name ?? null,
          rateLimitPerUser: 'rateLimitPerUser' in guildCh ? (guildCh.rateLimitPerUser ?? 0) : 0,
          isThread: guildCh.isThread(),
          createdAt: guildCh.createdAt?.toISOString() ?? null,
        },
      };
    } catch (err) {
      return this.mapError(err, 'Channel not found or access denied');
    }
  }

  async listServerEmojis(
    guildId: string,
  ): Promise<ActionResult<{ emojis: ServerEmojiEntry[]; totalCount: number; truncated: boolean }>> {
    try {
      const guild =
        this.client.guilds.cache.get(guildId) ?? (await this.client.guilds.fetch(guildId));
      const emojis: ServerEmojiEntry[] = [];
      let totalCount = 0;

      for (const e of guild.emojis.cache.values()) {
        if (!e.available || !e.name) continue;
        totalCount += 1;
        if (emojis.length < LIMITS.TOOLS.MAX_EMOJIS_RETURNED) {
          const animated = Boolean(e.animated);
          emojis.push({
            id: e.id,
            name: e.name,
            animated,
            mention: animated ? `<a:${e.name}:${e.id}>` : `<:${e.name}:${e.id}>`,
          });
        }
      }

      return {
        ok: true,
        data: {
          emojis,
          totalCount,
          truncated: totalCount > LIMITS.TOOLS.MAX_EMOJIS_RETURNED,
        },
      };
    } catch (err) {
      return this.mapError(err, 'Failed to list server emojis');
    }
  }

  async listServerStickers(
    guildId: string,
  ): Promise<ActionResult<{ stickers: ServerStickerEntry[] }>> {
    try {
      const guild =
        this.client.guilds.cache.get(guildId) ?? (await this.client.guilds.fetch(guildId));
      const collection =
        guild.stickers.cache.size > 0 ? guild.stickers.cache : await guild.stickers.fetch();

      const stickers: ServerStickerEntry[] = [];
      for (const s of collection.values()) {
        if (s.available === false) continue;
        stickers.push({
          id: s.id,
          name: s.name,
          description: s.description ?? null,
          tags: s.tags ?? null,
        });
      }

      return { ok: true, data: { stickers } };
    } catch (err) {
      return this.mapError(err, 'Failed to list server stickers');
    }
  }

  private async verifyHistoryAccess(
    channelId: string,
    callerUserId: string,
  ): Promise<ActionResult<{ channel: TextBasedChannel; channelName: string }>> {
    const botId = this.getBotId();
    if (!botId) return { ok: false, error: 'Bot client not ready.' };

    const ch = await this.fetchTextChannel(channelId);
    if (!ch) return { ok: false, error: 'Channel not found or access denied.' };

    if (ch.isDMBased()) {
      if (ch.type === ChannelType.DM && ch.recipientId !== callerUserId) {
        return { ok: false, error: 'Channel not found or access denied.' };
      }
      return { ok: true, data: { channel: ch, channelName: 'direct-message' } };
    }

    const guildCh = ch as GuildBasedChannel;
    const botPerms = guildCh.permissionsFor(botId);
    if (
      !botPerms?.has(PermissionFlagsBits.ViewChannel) ||
      !botPerms.has(PermissionFlagsBits.ReadMessageHistory)
    ) {
      return { ok: false, error: 'Bot lacks ViewChannel or ReadMessageHistory in that channel.' };
    }

    const callerMember =
      guildCh.guild.members.cache.get(callerUserId) ??
      (await guildCh.guild.members.fetch({ user: callerUserId, cache: false }).catch(() => null));
    const callerPerms = callerMember ? guildCh.permissionsFor(callerMember) : null;
    if (
      !callerPerms?.has(PermissionFlagsBits.ViewChannel) ||
      !callerPerms.has(PermissionFlagsBits.ReadMessageHistory)
    ) {
      return { ok: false, error: 'Channel not found or access denied.' };
    }

    return { ok: true, data: { channel: ch, channelName: guildCh.name } };
  }

  private toTranscriptMessage(msg: import('discord.js').Message): TranscriptMessage | null {
    const text = (msg.cleanContent || msg.content || '').trim();
    if (!text) return null; // Text-only: skip media-only / empty messages
    return {
      id: msg.id,
      authorName: msg.member?.displayName ?? msg.author.displayName ?? msg.author.username,
      content: text.slice(0, 1500),
      timestampIso: msg.createdAt.toISOString(),
    };
  }

  async fetchRecentTextMessages(
    channelId: string,
    callerUserId: string,
    limit: number,
  ): Promise<ActionResult<{ channelName: string; messages: TranscriptMessage[] }>> {
    const access = await this.verifyHistoryAccess(channelId, callerUserId);
    if (!access.ok) return access;

    const clamped = Math.max(1, Math.min(100, Math.trunc(limit)));
    try {
      const fetched = await access.data.channel.messages.fetch({ limit: clamped, cache: false });
      const messages = Array.from(fetched.values())
        .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
        .map((m) => this.toTranscriptMessage(m))
        .filter((m): m is TranscriptMessage => m !== null);

      return { ok: true, data: { channelName: access.data.channelName, messages } };
    } catch (err) {
      return this.mapError(err, 'Failed to fetch channel messages');
    }
  }

  async fetchTextMessagesAround(
    _guildId: string | null,
    channelId: string,
    messageId: string,
    callerUserId: string,
    radius = 50,
  ): Promise<
    ActionResult<{
      channelName: string;
      targetFound: boolean;
      aboveCount: number;
      belowCount: number;
      messages: TranscriptMessage[];
    }>
  > {
    const access = await this.verifyHistoryAccess(channelId, callerUserId);
    if (!access.ok) return access;

    const clampedRadius = Math.max(1, Math.min(50, Math.trunc(radius)));
    const ch = access.data.channel;

    try {
      // Fetch 50 above + target + 50 below in parallel; handle missing above/below gracefully
      const [beforeCol, targetMsg, afterCol] = await Promise.all([
        ch.messages.fetch({ before: messageId, limit: clampedRadius, cache: false }).catch(() => null),
        ch.messages.fetch({ message: messageId, cache: false }).catch(() => null),
        ch.messages.fetch({ after: messageId, limit: clampedRadius, cache: false }).catch(() => null),
      ]);

      const beforeList = beforeCol
        ? Array.from(beforeCol.values())
            .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
            .map((m) => this.toTranscriptMessage(m))
            .filter((m): m is TranscriptMessage => m !== null)
        : [];
      const targetEntry = targetMsg ? this.toTranscriptMessage(targetMsg) : null;
      const afterList = afterCol
        ? Array.from(afterCol.values())
            .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
            .map((m) => this.toTranscriptMessage(m))
            .filter((m): m is TranscriptMessage => m !== null)
        : [];

      const messages: TranscriptMessage[] = [
        ...beforeList,
        ...(targetEntry ? [targetEntry] : []),
        ...afterList,
      ];

      return {
        ok: true,
        data: {
          channelName: access.data.channelName,
          targetFound: Boolean(targetMsg),
          aboveCount: beforeList.length,
          belowCount: afterList.length,
          messages,
        },
      };
    } catch (err) {
      return this.mapError(err, 'Failed to fetch messages around target link');
    }
  }
}
