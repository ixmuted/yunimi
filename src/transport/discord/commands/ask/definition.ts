import { SlashCommandBuilder } from 'discord.js';

export const askCommandDefinition = new SlashCommandBuilder()
  .setName('ask')
  .setDescription('Ask Yunimi a question')
  .addStringOption((opt) =>
    opt
      .setName('prompt')
      .setDescription('Your message or question for Yunimi')
      .setRequired(true)
      .setMaxLength(2000),
  );
