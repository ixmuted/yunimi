import type { Message } from 'discord.js';

export interface ResolvedMentionEntry {
  readonly kind: 'user' | 'role' | 'channel';
  readonly id: string;
  readonly label: string;
}

export interface MentionResolutionResult {
  readonly cleanedText: string;
  readonly mentionsReferenceBlock: string;
  readonly entries: readonly ResolvedMentionEntry[];
}

const USER_MENTION_RE = /<@!?(\d{17,20})>/g;
const ROLE_MENTION_RE = /<@&(\d{17,20})>/g;
const CHANNEL_MENTION_RE = /<#(\d{17,20})>/g;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function resolveMentions(
  rawText: string,
  message: Message,
  botUserId: string | undefined,
): MentionResolutionResult {
  let working = rawText;

  if (botUserId) {
    const botRe = new RegExp(`<@!?${escapeRegex(botUserId)}>`, 'g');
    working = working.replace(botRe, '').trim();
  }

  const seen = new Map<string, ResolvedMentionEntry>();

  working = working.replace(USER_MENTION_RE, (_m, userId: string) => {
    const member = message.mentions.members?.get(userId) ?? message.guild?.members.cache.get(userId);
    const user = message.mentions.users.get(userId) ?? message.client.users.cache.get(userId);
    const displayName = member?.displayName ?? user?.displayName ?? user?.username;
    const username = user?.username;
    const label = displayName
      ? username && displayName !== username
        ? `${displayName} (@${username})`
        : displayName
      : `user:${userId}`;

    const key = `user:${userId}`;
    if (!seen.has(key)) seen.set(key, { kind: 'user', id: userId, label });
    return `@${displayName ?? userId}`;
  });

  working = working.replace(ROLE_MENTION_RE, (_m, roleId: string) => {
    const role = message.mentions.roles.get(roleId) ?? message.guild?.roles.cache.get(roleId);
    const roleName = role?.name ?? `role:${roleId}`;
    const key = `role:${roleId}`;
    if (!seen.has(key)) seen.set(key, { kind: 'role', id: roleId, label: roleName });
    return `@${roleName}`;
  });

  working = working.replace(CHANNEL_MENTION_RE, (_m, channelId: string) => {
    const ch =
      message.mentions.channels.get(channelId) ??
      message.guild?.channels.cache.get(channelId) ??
      message.client.channels.cache.get(channelId);
    const channelName =
      ch && 'name' in ch && typeof ch.name === 'string' ? ch.name : `channel:${channelId}`;
    const key = `channel:${channelId}`;
    if (!seen.has(key)) seen.set(key, { kind: 'channel', id: channelId, label: channelName });
    return `#${channelName}`;
  });

  const entries = Array.from(seen.values());
  const mentionsReferenceBlock =
    entries.length > 0
      ? [
          '[Mentions Reference]',
          ...entries.map((e) => {
            if (e.kind === 'user') return `- User: ${e.label} (ID: ${e.id})`;
            if (e.kind === 'role') return `- Role: @${e.label} (ID: ${e.id})`;
            return `- Channel: #${e.label} (ID: ${e.id})`;
          }),
        ].join('\n')
      : '';

  return {
    cleanedText: working.replace(/\s{2,}/g, ' ').trim(),
    mentionsReferenceBlock,
    entries,
  };
}
