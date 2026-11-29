import { InteractionContextType, SlashCommandBuilder } from 'discord.js';

export const memoryCommandDefinition = new SlashCommandBuilder()
  .setName('memory')
  .setDescription('View, search, export, or delete what Yunimi remembers about you')
  .setContexts(InteractionContextType.Guild, InteractionContextType.BotDM)
  .addSubcommand((sub) =>
    sub
      .setName('view')
      .setDescription('View your L0 profile card and active memories'),
  )
  .addSubcommand((sub) =>
    sub
      .setName('search')
      .setDescription('Search your saved memories semantically')
      .addStringOption((opt) =>
        opt
          .setName('query')
          .setDescription('What to search for')
          .setRequired(true)
          .setMaxLength(200),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('relationship')
      .setDescription('View or reset your relationship state with Yunimi')
      .addBooleanOption((opt) =>
        opt.setName('reset').setDescription('Reset bond stage, vibe, and inside jokes'),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('forget')
      .setDescription('Forget a specific memory by ID or phrase')
      .addStringOption((opt) =>
        opt
          .setName('target')
          .setDescription('Fact ID or matching phrase')
          .setRequired(true)
          .setMaxLength(200),
      ),
  )
  .addSubcommand((sub) =>
    sub.setName('export').setDescription('Export all your saved memories as JSON'),
  )
  .addSubcommand((sub) =>
    sub
      .setName('delete-all')
      .setDescription('Permanently delete all your saved memories and relationship data'),
  );
