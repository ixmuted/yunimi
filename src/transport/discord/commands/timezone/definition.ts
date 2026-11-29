import { SlashCommandBuilder } from 'discord.js';

export const timezoneCommandDefinition = new SlashCommandBuilder()
  .setName('timezone')
  .setDescription('View or set your IANA timezone for Yunimi time tools')
  .addStringOption((opt) =>
    opt
      .setName('iana')
      .setDescription('IANA timezone identifier (e.g. Asia/Kolkata, America/New_York, UTC)')
      .setRequired(false),
  );
