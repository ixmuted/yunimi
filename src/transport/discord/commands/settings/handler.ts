import type { ChatInputCommandInteraction } from 'discord.js';
import {
  replyWithMainSettingsHub,
  type SettingsUiDeps,
} from '../../components/settings-v2.ui.js';

export async function handleSettingsCommand(
  interaction: ChatInputCommandInteraction,
  deps: SettingsUiDeps,
): Promise<void> {
  await replyWithMainSettingsHub(interaction, deps);
}
