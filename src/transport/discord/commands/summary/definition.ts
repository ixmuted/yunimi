import { SlashCommandBuilder } from 'discord.js';

export const summaryCommandDefinition = new SlashCommandBuilder()
  .setName('summary')
  .setDescription('Summarize recent Discord chat messages (max 100), a message link, YouTube video, or webpage')
  .addIntegerOption((opt) =>
    opt
      .setName('count')
      .setDescription('Number of recent text messages to summarize (1-100, default 30)')
      .setMinValue(1)
      .setMaxValue(100)
      .setRequired(false),
  )
  .addStringOption((opt) =>
    opt
      .setName('link')
      .setDescription('Discord message link (50 above & below), YouTube video URL, or website URL')
      .setRequired(false),
  )
  .addStringOption((opt) =>
    opt
      .setName('focus')
      .setDescription('Optional topic or angle to focus the summary on')
      .setMaxLength(200)
      .setRequired(false),
  );
