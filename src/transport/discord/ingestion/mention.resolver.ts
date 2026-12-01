import type { Message } from 'discord.js';

export interface ResolvedMentionEntry {
  readonly kind: 'user' | 'role' | 'channel';
  readonly id: string;
  readonly label: string;
  readonly username?: string;
  readonly displayName?: string;
  readonly nickname?: string | null;
  readonly globalName?: string | null;
}

export interface MentionResolutionResult {
  readonly cleanedText: string;
  readonly mentionsReferenceBlock: string;
  readonly entries: readonly ResolvedMentionEntry[];
}

export interface MentionUserCandidate {
  readonly id: string;
  readonly username?: string;
  readonly displayName?: string;
  readonly nickname?: string | null;
  readonly globalName?: string | null;
}

const USER_MENTION_RE = /<@!?(\d{17,20})>/g;
const ROLE_MENTION_RE = /<@&(\d{17,20})>/g;
const CHANNEL_MENTION_RE = /<#(\d{17,20})>/g;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Formats a Discord user's identity clearly for the LLM, showing display name,
 * username, server nickname (when distinct), and exact <@ID> ping syntax.
 */
export function formatUserIdentity(user: MentionUserCandidate): string {
  const display = user.displayName?.trim() || user.username?.trim() || `user:${user.id}`;
  const parts: string[] = [];
  if (user.username && user.username.toLowerCase() !== display.toLowerCase()) {
    parts.push(`@${user.username}`);
  } else if (user.username) {
    parts.push(`@${user.username}`);
  }
  if (
    user.nickname &&
    user.nickname.trim() &&
    user.nickname.trim().toLowerCase() !== display.toLowerCase()
  ) {
    parts.push(`nick: ${user.nickname.trim()}`);
  }
  if (
    user.globalName &&
    user.globalName.trim() &&
    user.globalName.trim().toLowerCase() !== display.toLowerCase() &&
    user.globalName.trim().toLowerCase() !== (user.username ?? '').toLowerCase()
  ) {
    parts.push(`global: ${user.globalName.trim()}`);
  }
  parts.push(`ID: ${user.id} → ping: <@${user.id}>`);
  return `${display} (${parts.join(' | ')})`;
}

/**
 * Converts plain `@username`, `@displayName`, or `@nickname` written by the LLM
 * into real Discord `<@userId>` mentions, while preserving code blocks, inline
 * code, email addresses, and existing `<@userId>` tags.
 */
export function resolveOutgoingUserMentions(
  text: string,
  candidates: readonly MentionUserCandidate[],
): string {
  if (!text || !text.includes('@') || candidates.length === 0) return text;

  // Build alias -> userId list, preferring longer aliases first to avoid partial matches
  const aliasPairs: Array<{ alias: string; id: string }> = [];
  const seenAlias = new Set<string>();

  const registerAlias = (raw: string | null | undefined, id: string): void => {
    const cleaned = raw?.trim().replace(/^@+/, '');
    if (!cleaned || cleaned.length < 2) return;
    const key = cleaned.toLowerCase();
    // Never resolve generic words like "everyone" or "here"
    if (key === 'everyone' || key === 'here') return;
    if (seenAlias.has(key)) return;
    seenAlias.add(key);
    aliasPairs.push({ alias: cleaned, id });
  };

  for (const c of candidates) {
    if (!c.id || !/^\d{17,20}$/.test(c.id)) continue;
    registerAlias(c.username, c.id);
    registerAlias(c.nickname, c.id);
    registerAlias(c.displayName, c.id);
    registerAlias(c.globalName, c.id);
  }

  if (aliasPairs.length === 0) return text;

  aliasPairs.sort((a, b) => b.alias.length - a.alias.length);

  // Split by fenced code blocks and inline code so we never rewrite code snippets
  const segments = text.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
  return segments
    .map((seg, idx) => {
      // Odd indices are code blocks / inline code
      if (idx % 2 === 1) return seg;
      let out = seg;
      for (const { alias, id } of aliasPairs) {
        // Match @alias not preceded by word char / '<' (avoids emails & existing <@id>)
        // and not followed by a word char (avoids partial prefix matches)
        const re = new RegExp(`(?<![\\w<])@${escapeRegex(alias)}(?![\\w])`, 'gi');
        out = out.replace(re, `<@${id}>`);
      }
      return out;
    })
    .join('');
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
    const nickname = member?.nickname ?? null;
    const globalName = user?.globalName ?? null;
    const displayName = member?.displayName ?? user?.displayName ?? user?.username;
    const username = user?.username;
    const label = displayName
      ? username && displayName !== username
        ? `${displayName} (@${username})`
        : displayName
      : `user:${userId}`;

    const key = `user:${userId}`;
    if (!seen.has(key)) {
      seen.set(key, {
        kind: 'user',
        id: userId,
        label,
        username,
        displayName,
        nickname,
        globalName,
      });
    }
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
          '[Discord Mention Reference — use these exact formats to ping:]',
          ...entries.map((e) => {
            if (e.kind === 'user') {
              return `- User: ${formatUserIdentity({
                id: e.id,
                username: e.username,
                displayName: e.displayName ?? e.label,
                nickname: e.nickname,
                globalName: e.globalName,
              })}`;
            }
            if (e.kind === 'role') return `- Role: @${e.label} (ID: ${e.id} → <@&${e.id}>)`;
            return `- Channel: #${e.label} (ID: ${e.id} → <#${e.id}>)`;
          }),
        ].join('\n')
      : '';

  return {
    cleanedText: working.replace(/\s{2,}/g, ' ').trim(),
    mentionsReferenceBlock,
    entries,
  };
}
