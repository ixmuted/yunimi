import type { ChatInputCommandInteraction } from 'discord.js';
import {
  replyWithSettingsPanel,
  type SettingsUiDeps,
} from '../../components/settings-v2.ui.js';

export async function handleSettingsCommand(
  interaction: ChatInputCommandInteraction,
  deps: SettingsUiDeps,
): Promise<void> {
  const sub = interaction.options.getSubcommand(true);
  await replyWithSettingsPanel(
    interaction,
    sub === 'server' ? 'server' : 'user',
    deps,
  );
}
