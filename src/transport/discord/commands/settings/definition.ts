import { SlashCommandBuilder } from 'discord.js';

export const settingsCommandDefinition = new SlashCommandBuilder()
  .setName('settings')
  .setDescription('Configure Yunimi user or server settings')
  .addSubcommand((sub) =>
    sub.setName('user').setDescription('Open your personal Yunimi settings'),
  )
  .addSubcommand((sub) =>
    sub
      .setName('server')
      .setDescription('Open server-wide Yunimi settings (requires Manage Server)'),
  );
