import type { ChatInputCommandInteraction } from 'discord.js';
import type { GuildMemoryService } from '../../../../core/memory/guild-memory.service.js';
import type { GuildSharedFact } from '../../../../core/ports/memory.port.js';
import { assertManageGuild } from '../../../../shared/discord.helpers.js';
import {
  buildErrorCard,
  buildInfoCard,
  v2EphemeralFlags,
} from '../../../../shared/ui.helpers.js';

export async function handleServerMemoryCommand(
  interaction: ChatInputCommandInteraction,
  guildMemory: GuildMemoryService,
): Promise<void> {
  if (!interaction.guildId || !assertManageGuild(interaction)) {
    await interaction.reply({
      flags: v2EphemeralFlags(),
      components: [
        buildErrorCard('You need the **Manage Server** permission inside a server to manage server memory.'),
      ],
    });
    return;
  }

  const guildId = interaction.guildId;
  const sub = interaction.options.getSubcommand(true);

  if (sub === 'view') {
    const doc = await guildMemory.getGuildDoc(guildId);
    if (!doc || doc.facts.length === 0) {
      await interaction.reply({
        flags: v2EphemeralFlags(),
        components: [
          buildInfoCard(
            'Server Memory',
            '_No shared server facts saved yet._ Use `/server-memory add` to add one.',
          ),
        ],
      });
      return;
    }

    const lines = doc.facts
      .map((f, i) => `${i + 1}. \`${f.id}\` **[${f.category}]** ${f.text}`)
      .join('\n');
    await interaction.reply({
      flags: v2EphemeralFlags(),
      components: [
        buildInfoCard(
          `Server Memory (${doc.facts.length}/25)`,
          `**Server Card**\n${doc.card || '_Not compiled yet._'}\n\n**Facts**\n${lines}`,
        ),
      ],
    });
    return;
  }

  if (sub === 'add') {
    const fact = interaction.options.getString('fact', true);
    const category = (interaction.options.getString('category') ??
      'other') as GuildSharedFact['category'];
    const res = await guildMemory.addSharedFact(
      { kind: 'guild', userId: interaction.user.id, guildId },
      guildId,
      fact,
      category,
      interaction.user.id,
    );
    await interaction.reply({
      flags: v2EphemeralFlags(),
      components: [
        res.ok
          ? buildInfoCard('Server Fact Added', `Added **[${category}]**: ${fact}`)
          : buildErrorCard(res.error ?? 'Could not add server fact.'),
      ],
    });
    return;
  }

  if (sub === 'forget') {
    const target = interaction.options.getString('target', true).trim();
    const removed = await guildMemory.removeSharedFact(guildId, target);
    await interaction.reply({
      flags: v2EphemeralFlags(),
      components: [
        removed
          ? buildInfoCard('Server Fact Removed', `Removed server fact matching \`${target}\`.`)
          : buildErrorCard(`No server fact matched \`${target}\`.`),
      ],
    });
    return;
  }

  if (sub === 'clear') {
    await guildMemory.clearGuildMemory(guildId);
    await interaction.reply({
      flags: v2EphemeralFlags(),
      components: [
        buildInfoCard(
          'Server Memory Cleared',
          'Cleared shared server facts, member server notes, and social graph edges for this server.',
        ),
      ],
    });
    return;
  }

  if (sub === 'member') {
    const user = interaction.options.getUser('user', true);
    const shouldClear = interaction.options.getBoolean('clear') ?? false;
    if (shouldClear) {
      await guildMemory.deleteMemberProfile(guildId, user.id);
      await interaction.reply({
        flags: v2EphemeralFlags(),
        components: [
          buildInfoCard('Member Profile Cleared', `Cleared public server facts for <@${user.id}>.`),
        ],
      });
      return;
    }

    const profile = await guildMemory.getMemberProfile(guildId, user.id);
    if (!profile) {
      await interaction.reply({
        flags: v2EphemeralFlags(),
        components: [
          buildInfoCard('Member Server Profile', `No public server facts stored for <@${user.id}>.`),
        ],
      });
      return;
    }

    const body = [
      `**Member:** ${profile.displayName} (<@${profile.userId}>)`,
      profile.badges.length ? `**Badges:** ${profile.badges.join(', ')}` : null,
      profile.rolesSnapshot.length ? `**Roles:** ${profile.rolesSnapshot.join(', ')}` : null,
      profile.serverFacts.length
        ? `**Server Facts:**\n${profile.serverFacts.map((f) => `• ${f}`).join('\n')}`
        : '**Server Facts:** _None_',
    ]
      .filter(Boolean)
      .join('\n');

    await interaction.reply({
      flags: v2EphemeralFlags(),
      components: [buildInfoCard('Member Server Profile', body)],
    });
    return;
  }

  if (sub === 'social') {
    const userA = interaction.options.getUser('user_a', true);
    const userB = interaction.options.getUser('user_b', true);
    const shouldClear = interaction.options.getBoolean('clear') ?? false;
    if (shouldClear) {
      await guildMemory.deleteSocialEdge(guildId, userA.id, userB.id);
      await interaction.reply({
        flags: v2EphemeralFlags(),
        components: [
          buildInfoCard(
            'Social Edge Cleared',
            `Cleared social edge between <@${userA.id}> and <@${userB.id}>.`,
          ),
        ],
      });
      return;
    }

    const edge = await guildMemory.getSocialEdge(guildId, userA.id, userB.id);
    if (!edge) {
      await interaction.reply({
        flags: v2EphemeralFlags(),
        components: [
          buildInfoCard(
            'Social Edge',
            `No tracked relationship between <@${userA.id}> and <@${userB.id}>.`,
          ),
        ],
      });
      return;
    }

    const events = edge.recentEvents
      .map((ev) => `• [${ev.kind}] ${ev.note}`)
      .join('\n');
    const body = [
      `**Pair:** <@${edge.users[0]}> ↔ <@${edge.users[1]}>`,
      `**Relation:** \`${edge.relationType}\` (${edge.status}) | **Sentiment:** ${edge.sentiment.toFixed(2)}`,
      `**Summary:** ${edge.summary}`,
      events ? `**Recent Events:**\n${events}` : null,
    ]
      .filter(Boolean)
      .join('\n');

    await interaction.reply({
      flags: v2EphemeralFlags(),
      components: [buildInfoCard('Server Social Edge', body)],
    });
  }
}
