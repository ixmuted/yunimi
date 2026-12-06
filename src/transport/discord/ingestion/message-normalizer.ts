import {
  PermissionFlagsBits,
  type GuildMember,
  type Message,
  type PermissionsBitField,
} from 'discord.js';
import { parseOwnerUserIds } from '../../../config/env.schema.js';
import { LIMITS } from '../../../config/limits.config.js';
import {
  TRACKED_DISCORD_PERMS,
  type DiscordPermName,
} from '../../../core/ports/discord-actions.port.js';
import type {
  GuildMemberBadge,
  LiveMemberRoles,
} from '../../../core/ports/memory.port.js';
import type { NormalizedMessage } from '../../../core/ports/transport.port.js';
import { sanitizeUserText } from '../../../shared/text.helpers.js';
import {
  extractComponentsText,
  extractForwards,
} from './forward-extractor.js';
import type { GuildCapabilityGate } from './guild-capability.gate.js';
import { collectOwnerServerMedia } from './media-collector.js';
import { resolveMentions } from './mention.resolver.js';
import { resolveReplyChain } from './reply-chain.resolver.js';

const URL_RE = /https?:\/\/[^\s<>()]+/gi;

const PERM_FLAG_MAP: Readonly<Record<DiscordPermName, bigint>> = {
  Administrator: PermissionFlagsBits.Administrator,
  ManageGuild: PermissionFlagsBits.ManageGuild,
  ManageMessages: PermissionFlagsBits.ManageMessages,
  ManageThreads: PermissionFlagsBits.ManageThreads,
  CreatePublicThreads: PermissionFlagsBits.CreatePublicThreads,
  SendMessages: PermissionFlagsBits.SendMessages,
  SendMessagesInThreads: PermissionFlagsBits.SendMessagesInThreads,
  SendPolls: PermissionFlagsBits.SendPolls,
  AddReactions: PermissionFlagsBits.AddReactions,
  EmbedLinks: PermissionFlagsBits.EmbedLinks,
  ViewChannel: PermissionFlagsBits.ViewChannel,
};

function extractPermissionSet(
  perms: Readonly<PermissionsBitField> | null | undefined,
): ReadonlySet<DiscordPermName> {
  const out = new Set<DiscordPermName>();
  if (!perms) return out;
  for (const name of TRACKED_DISCORD_PERMS) {
    if (perms.has(PERM_FLAG_MAP[name])) {
      out.add(name);
    }
  }
  return out;
}

function serializePoll(message: Message): string | undefined {
  const poll = message.poll;
  if (!poll) return undefined;
  const q = poll.question.text ?? 'Poll';
  const options = Array.from(poll.answers.values()).map(
    (a) => `- ${a.text ?? 'Option'} (${a.voteCount} votes)`,
  );
  return [`[Poll: ${q}]`, ...options].join('\n');
}

function extractLiveMemberRoles(member: GuildMember): LiveMemberRoles {
  const guildOwnerId = member.guild.ownerId;
  const badges: GuildMemberBadge[] = [];

  if (member.id === guildOwnerId) badges.push('Owner');
  if (member.permissions.has(PermissionFlagsBits.Administrator)) badges.push('Admin');
  else if (
    member.permissions.has(PermissionFlagsBits.ManageGuild) ||
    member.permissions.has(PermissionFlagsBits.ModerateMembers) ||
    member.permissions.has(PermissionFlagsBits.ManageMessages)
  ) {
    badges.push('Mod');
  }
  if (member.premiumSinceTimestamp) badges.push('Booster');

  const roles = Array.from(member.roles.cache.values())
    .filter((r) => r.id !== member.guild.id)
    .sort((a, b) => b.position - a.position)
    .slice(0, LIMITS.MEMORY_V2.MAX_MEMBER_ROLES)
    .map((r) => r.name);

  return {
    userId: member.id,
    displayName: member.displayName,
    roles,
    badges,
  };
}

export class DiscordMessageNormalizer {
  private readonly ownerUserIds: ReadonlySet<string>;

  constructor(
    private readonly capabilityGate: GuildCapabilityGate,
    ownerUserId?: string | ReadonlySet<string>,
  ) {
    this.ownerUserIds = parseOwnerUserIds(ownerUserId);
  }

  async normalize(
    message: Message,
    botUserId: string | undefined,
    isDirectMention: boolean,
    prefetchedReference?: Message | null,
  ): Promise<{ normalized: NormalizedMessage; isTextOnlyMediaBlocked: boolean }> {
    const baseCapability = this.capabilityGate.evaluate(message.guildId);
    const isOwnerUser = this.ownerUserIds.has(message.author.id);
    const capability =
      isOwnerUser && !baseCapability.allowMedia
        ? { ...baseCapability, allowMedia: true }
        : baseCapability;
    const guildName = message.guild?.name ?? undefined;
    const channelName =
      message.guildId && 'name' in message.channel && typeof message.channel.name === 'string'
        ? message.channel.name
        : undefined;
    const mentions = resolveMentions(message.content, message, botUserId);

    const [replyChain, forwards] = await Promise.all([
      resolveReplyChain(message, capability.allowMedia, botUserId, prefetchedReference),
      Promise.resolve(extractForwards(message, capability.allowMedia)),
    ]);

    const pollText = serializePoll(message);
    const v2Lines = extractComponentsText(message.components as readonly unknown[] | undefined);
    const v2ComponentsText = v2Lines.length > 0 ? v2Lines.join('\n') : undefined;

    const hasTextFromReplyOrForward = Boolean(
      replyChain?.content ||
        replyChain?.embedsText ||
        forwards.snapshots.some((s) => s.content || s.embedsText || s.componentsText) ||
        pollText ||
        v2ComponentsText,
    );

    const isTextOnlyMediaBlocked =
      !capability.allowMedia &&
      this.capabilityGate.isMediaOnlyWithoutText(
        message,
        mentions.cleanedText,
        hasTextFromReplyOrForward,
      );

    if (isTextOnlyMediaBlocked) {
      const authorName =
        message.member?.displayName ??
        message.author.displayName ??
        message.author.username;
      return {
        isTextOnlyMediaBlocked: true,
        normalized: {
          messageId: message.id,
          channelId: message.channelId,
          channelName,
          guildId: message.guildId,
          guildName,
          isDm: !message.guildId,
          isOwnerGuild: false,
          isOwnerUser: this.ownerUserIds.has(message.author.id),
          authorId: message.author.id,
          authorName,
          authorUsername: message.author.username,
          timestampIso: message.createdAt.toISOString(),
          content: '',
          cleanContent: '',
          mentionedUserIds: [],
          liveRoles: [],
          forwards: [],
          media: [],
          skippedMediaCount: 0,
          mediaWarnings: [],
          detectedUrls: [],
          isDirectMention,
        },
      };
    }

    const mediaResult = await collectOwnerServerMedia({
      message,
      capability,
      extraAttachments: [
        ...(replyChain?.attachments ?? []),
        ...forwards.attachments,
      ],
      extraStickers: [...(replyChain?.stickers ?? []), ...forwards.stickers],
      extraEmbeds: [...(replyChain?.embeds ?? []), ...forwards.embeds],
    });

    const allTextForUrls = [
      mentions.cleanedText,
      replyChain?.content ?? '',
      ...forwards.snapshots.map((s) => s.content),
    ].join(' ');
    const detectedUrls = Array.from(new Set(allTextForUrls.match(URL_RE) ?? []));

    const mentionedUserIds = Array.from(message.mentions.users.keys()).filter(
      (id) => id !== botUserId && id !== message.author.id,
    );

    const liveRolesMap = new Map<string, LiveMemberRoles>();
    if (message.member) {
      liveRolesMap.set(message.member.id, extractLiveMemberRoles(message.member));
    }
    if (message.mentions.members) {
      for (const m of message.mentions.members.values()) {
        if (m.id === botUserId || liveRolesMap.size >= LIMITS.MEMORY_V2.MAX_PREFETCH_MEMBERS) {
          continue;
        }
        liveRolesMap.set(m.id, extractLiveMemberRoles(m));
      }
    }

    // Zero-API-call permission extraction directly from incoming gateway payload
    let callerPermissions: ReadonlySet<DiscordPermName> = new Set();
    let botPermissions: ReadonlySet<DiscordPermName> = new Set();
    if (message.inGuild()) {
      const chPermsForCaller = message.member
        ? message.channel.permissionsFor(message.member)
        : null;
      callerPermissions = extractPermissionSet(chPermsForCaller ?? message.member?.permissions);
      const botMember = message.guild.members.me;
      const chPermsForBot = botMember ? message.channel.permissionsFor(botMember) : null;
      botPermissions = extractPermissionSet(chPermsForBot);
    }

    const authorName =
      message.member?.displayName ??
      message.author.displayName ??
      message.author.username;

    const normalized: NormalizedMessage = {
      messageId: message.id,
      channelId: message.channelId,
      channelName,
      guildId: message.guildId,
      guildName,
      isDm: !message.guildId,
      isOwnerGuild: capability.isOwnerGuild,
      isOwnerUser: this.ownerUserIds.has(message.author.id),
      authorId: message.author.id,
      authorName,
      authorUsername: message.author.username,
      authorNickname: message.member?.nickname ?? null,
      authorGlobalName: message.author.globalName ?? null,
      timestampIso: message.createdAt.toISOString(),
      content: sanitizeUserText(message.content),
      cleanContent: sanitizeUserText(mentions.cleanedText),
      mentionsBlock: mentions.mentionsReferenceBlock || undefined,
      mentionedUserIds,
      mentionedUsers: mentions.entries
        .filter((e) => e.kind === 'user')
        .map((e) => ({
          id: e.id,
          username: e.username,
          displayName: e.displayName ?? e.label,
          nickname: e.nickname ?? null,
          globalName: e.globalName ?? null,
        })),
      liveRoles: Array.from(liveRolesMap.values()),
      callerPermissions,
      botPermissions,
      replyContext: replyChain
        ? {
            messageId: replyChain.messageId,
            authorId: replyChain.authorId,
            authorName: replyChain.authorName,
            authorUsername: replyChain.authorUsername,
            timestampIso: replyChain.timestampIso,
            content: replyChain.content,
            embedsText: replyChain.embedsText,
            forwardedText: replyChain.forwardedText,
            media: [],
          }
        : undefined,
      forwards: forwards.snapshots.map((s) => ({
        content: s.content,
        embedsText: s.embedsText,
        componentsText: s.componentsText,
        timestampIso: s.timestampIso,
        media: [],
      })),
      pollText,
      v2ComponentsText,
      media: mediaResult.items,
      skippedMediaCount: mediaResult.skippedCount,
      mediaWarnings: mediaResult.warnings,
      detectedUrls,
      isDirectMention,
    };

    return { normalized, isTextOnlyMediaBlocked };
  }
}
