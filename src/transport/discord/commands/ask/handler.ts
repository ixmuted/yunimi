import type { ChatInputCommandInteraction } from 'discord.js';
import { parseOwnerGuildIds } from '../../../../config/env.schema.js';
import type { MessageOrchestrator } from '../../../../core/pipeline/message-orchestrator.js';
import type { NormalizedMessage } from '../../../../core/ports/transport.port.js';
import { safeDefer } from '../../../../shared/discord.helpers.js';
import { sanitizeUserText } from '../../../../shared/text.helpers.js';
import type { DiscordStreamPresenter } from '../../presenters/stream-presenter.js';

const URL_RE = /https?:\/\/[^\s<>()]+/gi;

export async function handleAskCommand(
  interaction: ChatInputCommandInteraction,
  orchestrator: MessageOrchestrator,
  ownerGuildId: string | ReadonlySet<string>,
  presenter?: DiscordStreamPresenter,
): Promise<void> {
  const ownerGuildIds = parseOwnerGuildIds(ownerGuildId);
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
    isOwnerGuild: Boolean(interaction.guildId && ownerGuildIds.has(interaction.guildId)),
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

  // Stream directly into the deferred slash-command reply (no weird "> prompt" echo message)
  presenter?.bindInteraction(interaction);
  try {
    await orchestrator.handleMessage(normalized);
  } finally {
    presenter?.unbindInteraction(interaction.id);
  }
}
