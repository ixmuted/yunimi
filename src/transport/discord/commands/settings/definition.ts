import { SlashCommandBuilder } from 'discord.js';

export const settingsCommandDefinition = new SlashCommandBuilder()
  .setName('settings')
  .setDescription('Open Yunimi settings hub (preferences, timezone, memory, and server controls)');
