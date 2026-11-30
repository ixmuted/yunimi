import { SlashCommandBuilder } from 'discord.js';

export const askCommandDefinition = new SlashCommandBuilder()
  .setName('ask')
  .setDescription('Ask Yunimi anything')
  .addStringOption((opt) =>
    opt
      .setName('prompt')
      .setDescription('Your message')
      .setRequired(true)
      .setMaxLength(2000),
  );
