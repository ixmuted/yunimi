import {
  InteractionContextType,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from 'discord.js';

export const serverMemoryCommandDefinition = new SlashCommandBuilder()
  .setName('server-memory')
  .setDescription('Manage shared server memory, member server facts, and social graph (Admin)')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
  .setContexts(InteractionContextType.Guild)
  .addSubcommand((sub) =>
    sub.setName('view').setDescription('View the Server Card and shared server facts (max 25)'),
  )
  .addSubcommand((sub) =>
    sub
      .setName('add')
      .setDescription('Add a shared server fact (theme, rule, slang, event)')
      .addStringOption((opt) =>
        opt
          .setName('fact')
          .setDescription('Fact to remember for this server')
          .setRequired(true)
          .setMaxLength(160),
      )
      .addStringOption((opt) =>
        opt
          .setName('category')
          .setDescription('Fact category')
          .addChoices(
            { name: 'Theme', value: 'theme' },
            { name: 'Rule', value: 'rule' },
            { name: 'Slang', value: 'slang' },
            { name: 'Event', value: 'event' },
            { name: 'Channel', value: 'channel' },
            { name: 'Bot Role', value: 'bot_role' },
            { name: 'Other', value: 'other' },
          ),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('forget')
      .setDescription('Remove a shared server fact by number, ID, or keyword')
      .addStringOption((opt) =>
        opt
          .setName('target')
          .setDescription('Fact number, ID, or keyword')
          .setRequired(true)
          .setMaxLength(150),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('clear')
      .setDescription('Clear all shared server memory, member server facts, and social edges'),
  )
  .addSubcommand((sub) =>
    sub
      .setName('member')
      .setDescription('Inspect or clear public server-specific facts for a member')
      .addUserOption((opt) =>
        opt.setName('user').setDescription('Target member').setRequired(true),
      )
      .addBooleanOption((opt) =>
        opt.setName('clear').setDescription('Clear stored public server facts for this member'),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('social')
      .setDescription('Inspect or clear the social edge between two members')
      .addUserOption((opt) =>
        opt.setName('user_a').setDescription('First member').setRequired(true),
      )
      .addUserOption((opt) =>
        opt.setName('user_b').setDescription('Second member').setRequired(true),
      )
      .addBooleanOption((opt) =>
        opt.setName('clear').setDescription('Delete this social edge'),
      ),
  );
