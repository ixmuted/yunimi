import type { ChatInputCommandInteraction } from 'discord.js';
import {
  parseDiscordMessageLink,
  type SummaryService,
} from '../../../../core/summary/summary.service.js';
import { truncateText } from '../../../../shared/text.helpers.js';

export async function handleSummaryCommand(
  interaction: ChatInputCommandInteraction,
  summaryService: SummaryService,
): Promise<void> {
  await interaction.deferReply();

  const link = interaction.options.getString('link')?.trim();
  const count = interaction.options.getInteger('count') ?? 30;
  const focus = interaction.options.getString('focus')?.trim() || undefined;

  const result = link
    ? parseDiscordMessageLink(link)
      ? await summaryService.summarizeMessageLink({
          link,
          callerUserId: interaction.user.id,
          focus,
          mode: 'command',
        })
      : await summaryService.summarizeUrl({
          url: link,
          focus,
          mode: 'command',
        })
    : await summaryService.summarizeChat({
        channelId: interaction.channelId,
        callerUserId: interaction.user.id,
        count,
        focus,
        mode: 'command',
      });

  if (!result.ok) {
    await interaction.editReply({
      content: `⚠️ ${result.error ?? 'Could not generate a summary.'}`,
    });
    return;
  }

  let footer = '';
  if (result.sourceKind === 'discord_chat') {
    footer = `\n\n-# Summarized ${result.messageCount ?? count} text messages`;
  } else if (result.sourceKind === 'discord_message_link') {
    footer = `\n\n-# Context window: ${result.aboveCount ?? 0} above, ${result.belowCount ?? 0} below (${result.messageCount ?? 0} text messages total)`;
  } else if (result.sourceKind === 'youtube') {
    footer = `\n\n-# YouTube summary`;
  } else {
    footer = `\n\n-# Webpage summary`;
  }

  await interaction.editReply({
    content: truncateText(`${result.summary}${footer}`, 1990),
    allowedMentions: { parse: [] },
  });
}
