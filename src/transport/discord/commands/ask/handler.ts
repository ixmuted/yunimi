import type { ChatInputCommandInteraction } from 'discord.js';
import type { MessageOrchestrator } from '../../../../core/pipeline/message-orchestrator.js';
import type { NormalizedMessage } from '../../../../core/ports/transport.port.js';
import { safeDefer, safeReply } from '../../../../shared/discord.helpers.js';
import { sanitizeUserText } from '../../../../shared/text.helpers.js';

const URL_RE = /https?:\/\/[^\s<>()]+/gi;

export async function handleAskCommand(
  interaction: ChatInputCommandInteraction,
  orchestrator: MessageOrchestrator,
  ownerGuildId: string,
): Promise<void> {
  const prompt = sanitizeUserText(interaction.options.getString('prompt', true));
  await safeDefer(interaction, false);

  const memberName =
    interaction.member && 'displayName' in interaction.member
      ? String(interaction.member.displayName)
      : interaction.user.displayName;

  const normalized: NormalizedMessage = {
    messageId: interaction.id,
    channelId: interaction.channelId,
    guildId: interaction.guildId,
    isDm: !interaction.guildId,
    isOwnerGuild: interaction.guildId === ownerGuildId,
    authorId: interaction.user.id,
    authorName: memberName,
    authorUsername: interaction.user.username,
    timestampIso: interaction.createdAt.toISOString(),
    content: prompt,
    cleanContent: prompt,
    mentionedUserIds: [],
    liveRoles: [],
    forwards: [],
    media: [],
    skippedMediaCount: 0,
    mediaWarnings: [],
    detectedUrls: Array.from(new Set(prompt.match(URL_RE) ?? [])),
    isDirectMention: true,
  };

  await safeReply(interaction, { content: `> ${prompt.slice(0, 200)}` });
  await orchestrator.handleMessage(normalized);
}
