import {
  MessageFlags,
  PermissionFlagsBits,
  type ChatInputCommandInteraction,
  type InteractionReplyOptions,
  type Message,
  type MessageComponentInteraction,
  type ModalSubmitInteraction,
} from 'discord.js';
import { logger } from './logger.js';

export type RepliableDiscordInteraction =
  | ChatInputCommandInteraction
  | MessageComponentInteraction
  | ModalSubmitInteraction;

export async function safeDefer(
  interaction: RepliableDiscordInteraction,
  ephemeral = false,
): Promise<boolean> {
  if (interaction.deferred || interaction.replied) return true;
  try {
    await interaction.deferReply({
      flags: ephemeral ? MessageFlags.Ephemeral : undefined,
    });
    return true;
  } catch (err) {
    logger.warn(
      { err, interactionId: interaction.id },
      'Failed to defer Discord interaction',
    );
    return false;
  }
}

export async function safeReply(
  interaction: RepliableDiscordInteraction,
  payload: InteractionReplyOptions,
): Promise<boolean> {
  try {
    if (interaction.deferred) {
      await interaction.editReply({
        content: payload.content ?? null,
        embeds: payload.embeds,
        components: payload.components,
        allowedMentions: payload.allowedMentions,
      });
    } else if (interaction.replied) {
      await interaction.followUp(payload);
    } else {
      await interaction.reply(payload);
    }
    return true;
  } catch (err) {
    logger.warn(
      { err, interactionId: interaction.id },
      'Failed to reply to Discord interaction',
    );
    return false;
  }
}

export async function safeFetchMessage(
  channel: Message['channel'],
  messageId: string,
): Promise<Message | null> {
  try {
    return await channel.messages.fetch(messageId);
  } catch {
    return null;
  }
}

export function assertManageGuild(
  interaction: ChatInputCommandInteraction | MessageComponentInteraction,
): boolean {
  if (!interaction.guildId) return false;
  return Boolean(
    interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild),
  );
}
