import { AttachmentBuilder, MessageFlags, type ChatInputCommandInteraction } from 'discord.js';
import type { MemoryService } from '../../../../core/memory/memory.service.js';
import type { MemoryContext } from '../../../../core/ports/memory.port.js';
import {
  buildErrorCard,
  buildInfoCard,
  v2EphemeralFlags,
} from '../../../../shared/ui.helpers.js';

export async function handleMemoryCommand(
  interaction: ChatInputCommandInteraction,
  memoryService: MemoryService,
): Promise<void> {
  const sub = interaction.options.getSubcommand(true);
  const ctx: MemoryContext = interaction.guildId
    ? { kind: 'guild', userId: interaction.user.id, guildId: interaction.guildId }
    : { kind: 'dm', userId: interaction.user.id };

  if (sub === 'view') {
    const [profile, facts] = await Promise.all([
      memoryService.getOrLoadProfile(interaction.user.id),
      memoryService.listVisibleFacts(ctx),
    ]);
    const list =
      facts.length > 0
        ? facts
            .slice(0, 15)
            .map((f) => `• \`${f._id.slice(0, 8)}\` **[${f.kind}]** ${f.text}`)
            .join('\n')
        : '_No active memories stored yet._';

    const cardBlock = profile?.card ? `**Profile Summary**\n${profile.card}\n\n` : '';
    await interaction.reply({
      flags: v2EphemeralFlags(),
      components: [
        buildInfoCard(
          'Your Memory',
          `${cardBlock}**Visible Facts (${facts.length})**\n${list}`,
          'Use /memory forget or /memory delete-all anytime.',
        ),
      ],
    });
    return;
  }

  if (sub === 'search') {
    const query = interaction.options.getString('query', true);
    const hits = await memoryService.search(ctx, query, { limit: 8 });
    const body =
      hits.length > 0
        ? hits
            .map(
              (h) =>
                `• \`${h.factId.slice(0, 8)}\` **[${h.kind}]** ${h.text} *(${Math.round(h.score * 100)}%)*`,
            )
            .join('\n')
        : `No memories matched \`${query}\`.`;
    await interaction.reply({
      flags: v2EphemeralFlags(),
      components: [buildInfoCard(`Memory Search: ${query}`, body)],
    });
    return;
  }

  if (sub === 'relationship') {
    const shouldReset = interaction.options.getBoolean('reset') ?? false;
    if (shouldReset) {
      await memoryService.resetRelationship(interaction.user.id);
      await interaction.reply({
        flags: v2EphemeralFlags(),
        components: [
          buildInfoCard(
            'Relationship Reset',
            'Your bond stage, vibe, inside jokes, and milestones with Yunimi have been reset.',
          ),
        ],
      });
      return;
    }

    const profile = await memoryService.getOrLoadProfile(interaction.user.id);
    if (!profile) {
      await interaction.reply({
        flags: v2EphemeralFlags(),
        components: [buildInfoCard('Relationship State', 'No relationship state recorded yet.')],
      });
      return;
    }

    const r = profile.relationship;
    const body = [
      `**Bond Stage:** ${r.bondStage}${r.roleLabel ? ` (${r.roleLabel})` : ''}`,
      `**Vibe:** ${r.vibe}`,
      `**Total Turns:** ${r.stats.totalTurns}`,
      r.insideJokes.length ? `**Inside Jokes:** ${r.insideJokes.join(', ')}` : null,
      r.milestones.length ? `**Milestones:** ${r.milestones.join(', ')}` : null,
    ]
      .filter(Boolean)
      .join('\n');

    await interaction.reply({
      flags: v2EphemeralFlags(),
      components: [buildInfoCard('Your Relationship with Yunimi', body)],
    });
    return;
  }

  if (sub === 'forget') {
    const target = interaction.options.getString('target', true).trim();
    const isUuidLike = /^[0-9a-f-]{8,}$/i.test(target);
    const res = await memoryService.forget(
      ctx,
      isUuidLike ? { factId: target } : { query: target },
    );
    await interaction.reply({
      flags: v2EphemeralFlags(),
      components: [
        res.deletedCount > 0
          ? buildInfoCard('Memory Forgotten', `Deleted ${res.deletedCount} matching fact(s).`)
          : buildErrorCard(`No saved memory matched \`${target}\`.`),
      ],
    });
    return;
  }

  if (sub === 'export') {
    const [profile, facts] = await Promise.all([
      memoryService.getOrLoadProfile(interaction.user.id),
      memoryService.listVisibleFacts({ kind: 'dm', userId: interaction.user.id }),
    ]);
    const payload = JSON.stringify(
      {
        exportedAt: new Date().toISOString(),
        userId: interaction.user.id,
        profile,
        facts: facts.map(({ emb: _emb, ...rest }) => rest),
      },
      null,
      2,
    );
    const file = new AttachmentBuilder(Buffer.from(payload, 'utf8'), {
      name: `yunimi-memory-${interaction.user.id}.json`,
    });
    await interaction.reply({
      flags: MessageFlags.Ephemeral,
      content: `Exported **${facts.length}** memory fact(s).`,
      files: [file],
    });
    return;
  }

  if (sub === 'delete-all') {
    const res = await memoryService.deleteAllUserMemory(interaction.user.id);
    await interaction.reply({
      flags: v2EphemeralFlags(),
      components: [
        buildInfoCard(
          'All Memories Deleted',
          `Permanently deleted **${res.deletedFacts}** fact(s), your profile card, and relationship state.`,
        ),
      ],
    });
  }
}
