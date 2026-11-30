import { SlashCommandBuilder } from 'discord.js';

export const settingsCommandDefinition = new SlashCommandBuilder()
  .setName('settings')
  .setDescription('Configure Yunimi settings');
