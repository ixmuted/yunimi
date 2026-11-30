import {
  ActionRowBuilder,
  AttachmentBuilder,
  ContainerBuilder,
  ModalBuilder,
  PermissionFlagsBits,
  TextDisplayBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type ChannelSelectMenuInteraction,
  type ModalSubmitInteraction,
} from 'discord.js';
import { LIMITS } from '../../../../config/limits.config.js';
import { buildConversationKey } from '../../../../core/pipeline/message-orchestrator.js';
import type { MemoryContext } from '../../../../core/ports/memory.port.js';
import { isValidIanaTimezone } from '../../../../shared/date.helpers.js';
import { assertManageGuild } from '../../../../shared/discord.helpers.js';
import { truncateText } from '../../../../shared/text.helpers.js';
import {
  YUNIMI_ACCENT_COLOR,
  buildErrorCard,
  v2EphemeralFlags,
} from '../../../../shared/ui.helpers.js';
import {
  MAX_PERSONALITY_CHARS,
  SETTINGS_CUSTOM_IDS,
  downloadCooldowns,
  formatHistoryExport,
  panelAutoDeleter,
  type SettingsUiDeps,
} from './settings.helpers.js';
import {
  renderMainSettingsHub,
  renderServerSettingsPage,
  renderUserSettingsPage,
} from './settings.views.js';

export async function handleSettingsButton(
  interaction: ButtonInteraction,
  deps: SettingsUiDeps,
): Promise<void> {
  const id = interaction.customId;
  if (!id.startsWith('yunimi:')) return;

  const userId = interaction.user.id;
  const guildId = interaction.guildId;
  const channelId = interaction.channelId;
  const canManage = Boolean(guildId && assertManageGuild(interaction));

  panelAutoDeleter.touch(`${userId}:${channelId}`, () => interaction.deleteReply());

  if (id === SETTINGS_CUSTOM_IDS.NAV_MAIN) {
    await interaction.update({ components: [renderMainSettingsHub(canManage)] });
    return;
  }

  // User navigation
  if (id === SETTINGS_CUSTOM_IDS.NAV_USER_P1) {
    await interaction.update({ components: [await renderUserSettingsPage(1, userId, guildId, deps)] });
    return;
  }
  if (id === SETTINGS_CUSTOM_IDS.NAV_USER_P2) {
    await interaction.update({ components: [await renderUserSettingsPage(2, userId, guildId, deps)] });
    return;
  }

  // User actions
  if (id === SETTINGS_CUSTOM_IDS.USER_TZ_OPEN) {
    const current = await deps.settingsService.getUserSettings(userId);
    const modal = new ModalBuilder()
      .setCustomId(SETTINGS_CUSTOM_IDS.USER_TZ_MODAL)
      .setTitle('Set Timezone')
      .addComponents(
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.USER_TZ_INPUT)
            .setLabel('IANA Timezone (e.g. Asia/Kolkata, UTC)')
            .setStyle(TextInputStyle.Short)
            .setValue(current.timezone)
            .setRequired(true)
            .setMaxLength(64),
        ),
      );
    await interaction.showModal(modal);
    return;
  }

  if (id === SETTINGS_CUSTOM_IDS.USER_PERS_OPEN) {
    const current = await deps.settingsService.getUserSettings(userId);
    const input = new TextInputBuilder()
      .setCustomId(SETTINGS_CUSTOM_IDS.USER_PERS_INPUT)
      .setLabel('Personal persona (max 500 chars)')
      .setStyle(TextInputStyle.Paragraph)
      .setPlaceholder('e.g. Reply concisely with dry humor and code examples.')
      .setRequired(false)
      .setMaxLength(MAX_PERSONALITY_CHARS);
    if (current.customPersonality && current.customPersonality.trim().length > 0) {
      input.setValue(current.customPersonality.slice(0, MAX_PERSONALITY_CHARS));
    }
    const modal = new ModalBuilder()
      .setCustomId(SETTINGS_CUSTOM_IDS.USER_PERS_MODAL)
      .setTitle('Personal Persona')
      .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
    await interaction.showModal(modal);
    return;
  }

  if (id === SETTINGS_CUSTOM_IDS.USER_PERS_CLEAR) {
    await deps.settingsService.updateUserSettings(userId, { customPersonality: null });
    await interaction.update({
      components: [
        await renderUserSettingsPage(1, userId, guildId, deps, {
          statusNote: 'Personal persona reset to default.',
        }),
      ],
    });
    return;
  }

  if (id === SETTINGS_CUSTOM_IDS.USER_FMT_TEXT || id === SETTINGS_CUSTOM_IDS.USER_FMT_V2) {
    const format = id === SETTINGS_CUSTOM_IDS.USER_FMT_V2 ? 'v2_card' : 'text';
    await deps.settingsService.updateUserSettings(userId, { responseFormat: format });
    await interaction.update({ components: [await renderUserSettingsPage(1, userId, guildId, deps)] });
    return;
  }

  if (id === SETTINGS_CUSTOM_IDS.USER_CONT_TOGGLE) {
    const current = await deps.settingsService.getUserSettings(userId);
    await deps.settingsService.updateUserSettings(userId, { continuousReply: !current.continuousReply });
    await interaction.update({ components: [await renderUserSettingsPage(1, userId, guildId, deps)] });
    return;
  }

  if (id === SETTINGS_CUSTOM_IDS.USER_FAST_TOGGLE) {
    const current = await deps.settingsService.getUserSettings(userId);
    const nextVal = !(current.fastMode ?? true);
    await deps.settingsService.updateUserSettings(userId, { fastMode: nextVal });
    await interaction.update({
      components: [
        await renderUserSettingsPage(1, userId, guildId, deps, {
          statusNote: nextVal
            ? 'Fast Mode enabled (text-only, personality + last 5 messages).'
            : 'Fast Mode disabled (full memory, media & tools enabled).',
        }),
      ],
    });
    return;
  }

  if (id === SETTINGS_CUSTOM_IDS.USER_MEM_TOGGLE) {
    const current = await deps.settingsService.getUserSettings(userId);
    const nextVal = !current.memoryEnabled;
    await deps.settingsService.updateUserSettings(userId, {
      memoryEnabled: nextVal,
      crossContextEnabled: nextVal,
    });
    await interaction.update({ components: [await renderUserSettingsPage(2, userId, guildId, deps)] });
    return;
  }

  if (id === SETTINGS_CUSTOM_IDS.USER_CROSS_TOGGLE) {
    const current = await deps.settingsService.getUserSettings(userId);
    await deps.settingsService.updateUserSettings(userId, {
      crossContextEnabled: !current.crossContextEnabled,
    });
    await interaction.update({ components: [await renderUserSettingsPage(2, userId, guildId, deps)] });
    return;
  }

  if (id === SETTINGS_CUSTOM_IDS.USER_MEM_VIEW) {
    if (!deps.memoryService) {
      await interaction.update({
        components: [
          await renderUserSettingsPage(2, userId, guildId, deps, {
            statusNote: 'Memory service is unavailable.',
          }),
        ],
      });
      return;
    }
    const ctx: MemoryContext = guildId
      ? { kind: 'guild', userId, guildId }
      : { kind: 'dm', userId };
    const [profile, facts] = await Promise.all([
      deps.memoryService.getOrLoadProfile(userId),
      deps.memoryService.listVisibleFacts(ctx),
    ]);
    const summaryLines = [
      profile?.card
        ? `**Profile Card**\n${truncateText(profile.card, 500)}`
        : '**Profile Card**\n*None yet.*',
      facts.length > 0
        ? `**Active Facts (${facts.length})**\n${facts.slice(0, 8).map((f) => `• [${f.kind}] ${f.text}`).join('\n')}`
        : '**Active Facts**\n*No saved facts in this context.*',
    ].join('\n\n');
    await interaction.reply({
      flags: v2EphemeralFlags(),
      components: [
        new ContainerBuilder()
          .setAccentColor(YUNIMI_ACCENT_COLOR)
          .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
              `### Your Saved Memory\n\n${truncateText(summaryLines, 1800)}`,
            ),
          ),
      ],
    });
    return;
  }

  if (id === SETTINGS_CUSTOM_IDS.USER_DOWNLOAD_HIST) {
    if (downloadCooldowns.get(userId)) {
      await interaction.update({
        components: [
          await renderUserSettingsPage(2, userId, guildId, deps, {
            statusNote: 'Wait a few seconds before downloading again.',
          }),
        ],
      });
      return;
    }
    downloadCooldowns.set(userId, Date.now());
    const user = await deps.settingsService.getUserSettings(userId);
    const key = user.crossContextEnabled ? `user:${userId}` : `dm:${userId}`;
    const messages = await deps.conversationRepo.getRecent(key, LIMITS.CONTEXT.MAX_RECENT_MESSAGES);
    if (messages.length === 0) {
      await interaction.update({
        components: [
          await renderUserSettingsPage(2, userId, guildId, deps, {
            statusNote: 'No recent history to export.',
          }),
        ],
      });
      return;
    }
    const buf = formatHistoryExport(interaction.user.username, messages);
    await interaction.reply({
      content: `Exported ${messages.length} recent message(s).`,
      files: [new AttachmentBuilder(buf, { name: 'yunimi-history.txt' })],
      ephemeral: true,
    });
    return;
  }

  if (id === SETTINGS_CUSTOM_IDS.USER_CLEAR_ASK) {
    await interaction.update({
      components: [await renderUserSettingsPage(2, userId, guildId, deps, { confirmClear: true })],
    });
    return;
  }

  if (id === SETTINGS_CUSTOM_IDS.USER_CLEAR_CONFIRM) {
    await Promise.all([
      deps.conversationRepo.clear(`dm:${userId}`),
      deps.conversationRepo.clear(`user:${userId}`),
      deps.memoryService ? deps.memoryService.deleteAllUserMemory(userId) : Promise.resolve(),
    ]);
    await interaction.update({
      components: [
        await renderUserSettingsPage(2, userId, guildId, deps, {
          statusNote: 'Cleared your chat context and saved personal memory.',
        }),
      ],
    });
    return;
  }

  // Server navigation & actions (require ManageGuild)
  if (!guildId || !canManage) {
    await interaction.reply({
      flags: v2EphemeralFlags(),
      components: [
        buildErrorCard('You need the **Manage Server** permission to modify server settings.'),
      ],
    });
    return;
  }

  if (id === SETTINGS_CUSTOM_IDS.NAV_SERVER_P1) {
    await interaction.update({
      components: [await renderServerSettingsPage(1, guildId, channelId, userId, deps)],
    });
    return;
  }
  if (id === SETTINGS_CUSTOM_IDS.NAV_SERVER_P2) {
    await interaction.update({
      components: [await renderServerSettingsPage(2, guildId, channelId, userId, deps)],
    });
    return;
  }

  if (id === SETTINGS_CUSTOM_IDS.SERVER_OVERRIDE_TOGGLE) {
    const current = await deps.settingsService.getGuildSettings(guildId);
    await deps.settingsService.updateGuildSettings(guildId, {
      serverOverride: !current.serverOverride,
    });
    await interaction.update({
      components: [await renderServerSettingsPage(1, guildId, channelId, userId, deps)],
    });
    return;
  }

  if (id === SETTINGS_CUSTOM_IDS.SERVER_FAST_TOGGLE) {
    const current = await deps.settingsService.getGuildSettings(guildId);
    const nextVal = !(current.fastMode ?? true);
    await deps.settingsService.updateGuildSettings(guildId, { fastMode: nextVal });
    await interaction.update({
      components: [
        await renderServerSettingsPage(1, guildId, channelId, userId, deps, {
          statusNote: nextVal
            ? 'Server Fast Mode enabled (enforced for all members when Server Override is On).'
            : 'Server Fast Mode disabled (enforced for all members when Server Override is On).',
        }),
      ],
    });
    return;
  }

  if (id === SETTINGS_CUSTOM_IDS.SERVER_PERS_OPEN) {
    const current = await deps.settingsService.getGuildSettings(guildId);
    const input = new TextInputBuilder()
      .setCustomId(SETTINGS_CUSTOM_IDS.SERVER_PERS_INPUT)
      .setLabel('Server persona (max 500 chars)')
      .setStyle(TextInputStyle.Paragraph)
      .setPlaceholder('e.g. Keep replies upbeat and gaming-themed.')
      .setRequired(false)
      .setMaxLength(MAX_PERSONALITY_CHARS);
    if (current.customPersonality && current.customPersonality.trim().length > 0) {
      input.setValue(current.customPersonality.slice(0, MAX_PERSONALITY_CHARS));
    }
    const modal = new ModalBuilder()
      .setCustomId(SETTINGS_CUSTOM_IDS.SERVER_PERS_MODAL)
      .setTitle('Server Persona')
      .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
    await interaction.showModal(modal);
    return;
  }

  if (id === SETTINGS_CUSTOM_IDS.SERVER_PERS_CLEAR) {
    await deps.settingsService.updateGuildSettings(guildId, { customPersonality: null });
    await interaction.update({
      components: [
        await renderServerSettingsPage(1, guildId, channelId, userId, deps, {
          statusNote: 'Server persona reset to default.',
        }),
      ],
    });
    return;
  }

  if (id === SETTINGS_CUSTOM_IDS.SERVER_FMT_TEXT || id === SETTINGS_CUSTOM_IDS.SERVER_FMT_V2) {
    const format = id === SETTINGS_CUSTOM_IDS.SERVER_FMT_V2 ? 'v2_card' : 'text';
    await deps.settingsService.updateGuildSettings(guildId, { responseFormat: format });
    await interaction.update({
      components: [await renderServerSettingsPage(1, guildId, channelId, userId, deps)],
    });
    return;
  }

  if (id === SETTINGS_CUSTOM_IDS.SERVER_TOGGLE_THIS_CONT_CH) {
    const current = await deps.settingsService.getGuildSettings(guildId);
    const exists = current.continuousChannels.includes(channelId);
    const next = exists
      ? current.continuousChannels.filter((c) => c !== channelId)
      : [...current.continuousChannels, channelId];
    await deps.settingsService.updateGuildSettings(guildId, { continuousChannels: next });
    await interaction.update({
      components: [
        await renderServerSettingsPage(2, guildId, channelId, userId, deps, {
          statusNote: exists
            ? 'Auto-reply turned off for this channel.'
            : 'Auto-reply turned on for this channel.',
        }),
      ],
    });
    return;
  }

  if (id === SETTINGS_CUSTOM_IDS.SERVER_ALL_CH) {
    await deps.settingsService.updateGuildSettings(guildId, { allowedChannels: [] });
    await interaction.update({
      components: [
        await renderServerSettingsPage(2, guildId, channelId, userId, deps, {
          statusNote: 'Allowed channels reset to all channels.',
        }),
      ],
    });
    return;
  }

  // Unified Server Memory toggle: controls both shared server memory AND server-wide shared history
  if (id === SETTINGS_CUSTOM_IDS.SERVER_MEM_TOGGLE) {
    const current = await deps.settingsService.getGuildSettings(guildId);
    const nextVal = !current.serverMemoryEnabled;
    await deps.settingsService.updateGuildSettings(guildId, {
      serverMemoryEnabled: nextVal,
      serverChatHistory: nextVal,
    });
    await interaction.update({
      components: [
        await renderServerSettingsPage(2, guildId, channelId, userId, deps, {
          statusNote: nextVal
            ? 'Unified Server Memory enabled (shared history + server knowledge).'
            : 'Server Memory disabled (per-channel history only).',
        }),
      ],
    });
    return;
  }

  if (id === SETTINGS_CUSTOM_IDS.SERVER_MEM_VIEW) {
    if (!deps.guildMemoryService) {
      await interaction.update({
        components: [
          await renderServerSettingsPage(2, guildId, channelId, userId, deps, {
            statusNote: 'Server memory service unavailable.',
          }),
        ],
      });
      return;
    }
    const doc = await deps.guildMemoryService.getGuildDoc(guildId);
    const facts = doc?.facts ?? [];
    const body = [
      doc?.card ? `**Server Card**\n${truncateText(doc.card, 500)}` : '**Server Card**\n*None yet.*',
      facts.length > 0
        ? `**Shared Server Facts (${facts.length})**\n${facts.slice(0, 10).map((f, i) => `${i + 1}. [${f.category}] ${f.text}`).join('\n')}`
        : '**Shared Server Facts**\n*No shared facts saved.*',
    ].join('\n\n');
    await interaction.reply({
      flags: v2EphemeralFlags(),
      components: [
        new ContainerBuilder()
          .setAccentColor(YUNIMI_ACCENT_COLOR)
          .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
              `### Server Memory\n\n${truncateText(body, 1800)}`,
            ),
          ),
      ],
    });
    return;
  }

  if (id === SETTINGS_CUSTOM_IDS.SERVER_DOWNLOAD_HIST) {
    if (downloadCooldowns.get(`s:${userId}`)) {
      await interaction.update({
        components: [
          await renderServerSettingsPage(2, guildId, channelId, userId, deps, {
            statusNote: 'Wait a few seconds before downloading again.',
          }),
        ],
      });
      return;
    }
    downloadCooldowns.set(`s:${userId}`, Date.now());
    const guild = await deps.settingsService.getGuildSettings(guildId);
    const convKey = buildConversationKey(guildId, channelId, userId, Boolean(guild.serverChatHistory));
    const messages = await deps.conversationRepo.getRecent(
      convKey,
      LIMITS.CONTEXT.MAX_RECENT_MESSAGES,
    );
    if (messages.length === 0) {
      await interaction.update({
        components: [
          await renderServerSettingsPage(2, guildId, channelId, userId, deps, {
            statusNote: 'No recent history to export.',
          }),
        ],
      });
      return;
    }
    const label = guild.serverChatHistory
      ? `Server (${interaction.guild?.name ?? guildId})`
      : `Channel #${channelId}`;
    const buf = formatHistoryExport(label, messages);
    await interaction.reply({
      content: `Exported ${messages.length} recent message(s).`,
      files: [new AttachmentBuilder(buf, { name: 'yunimi-server-history.txt' })],
      ephemeral: true,
    });
    return;
  }

  if (id === SETTINGS_CUSTOM_IDS.SERVER_CLEAR_ASK) {
    await interaction.update({
      components: [
        await renderServerSettingsPage(2, guildId, channelId, userId, deps, { confirmClear: true }),
      ],
    });
    return;
  }

  if (id === SETTINGS_CUSTOM_IDS.SERVER_CLEAR_CONFIRM) {
    await Promise.all([
      deps.conversationRepo.clear(`guild:${guildId}:shared`),
      deps.conversationRepo.clear(`guild:${guildId}:channel:${channelId}`),
      deps.guildMemoryService ? deps.guildMemoryService.clearGuildMemory(guildId) : Promise.resolve(),
    ]);
    await interaction.update({
      components: [
        await renderServerSettingsPage(2, guildId, channelId, userId, deps, {
          statusNote: 'Cleared server/channel history and shared server memory.',
        }),
      ],
    });
  }
}

export async function handleSettingsChannelSelect(
  interaction: ChannelSelectMenuInteraction,
  deps: SettingsUiDeps,
): Promise<void> {
  if (interaction.customId !== SETTINGS_CUSTOM_IDS.SERVER_ALLOWED_CH) return;
  if (!interaction.guildId || !assertManageGuild(interaction)) {
    await interaction.reply({
      flags: v2EphemeralFlags(),
      components: [buildErrorCard('You need the **Manage Server** permission to modify channels.')],
    });
    return;
  }

  panelAutoDeleter.touch(`${interaction.user.id}:${interaction.channelId}`, () =>
    interaction.deleteReply(),
  );

  await deps.settingsService.updateGuildSettings(interaction.guildId, {
    allowedChannels: [...interaction.values],
  });

  await interaction.update({
    components: [
      await renderServerSettingsPage(
        2,
        interaction.guildId,
        interaction.channelId,
        interaction.user.id,
        deps,
      ),
    ],
  });
}

export async function handleSettingsModalSubmit(
  interaction: ModalSubmitInteraction,
  deps: SettingsUiDeps,
): Promise<void> {
  const id = interaction.customId;

  if (id === SETTINGS_CUSTOM_IDS.USER_TZ_MODAL) {
    const tz = interaction.fields.getTextInputValue(SETTINGS_CUSTOM_IDS.USER_TZ_INPUT).trim();
    if (!isValidIanaTimezone(tz)) {
      await interaction.reply({
        flags: v2EphemeralFlags(),
        components: [
          buildErrorCard(
            `\`${tz}\` is not a valid IANA timezone. Examples: \`Asia/Kolkata\`, \`America/New_York\`, \`UTC\`.`,
          ),
        ],
      });
      return;
    }

    await deps.settingsService.updateUserSettings(interaction.user.id, { timezone: tz });
    await interaction.reply({
      flags: v2EphemeralFlags(),
      components: [
        await renderUserSettingsPage(1, interaction.user.id, interaction.guildId, deps, {
          statusNote: `Timezone updated to ${tz}.`,
        }),
      ],
    });
    panelAutoDeleter.touch(`${interaction.user.id}:${interaction.channelId}`, () =>
      interaction.deleteReply(),
    );
    return;
  }

  if (id === SETTINGS_CUSTOM_IDS.USER_PERS_MODAL) {
    const raw = interaction.fields
      .getTextInputValue(SETTINGS_CUSTOM_IDS.USER_PERS_INPUT)
      .trim()
      .slice(0, MAX_PERSONALITY_CHARS);
    await deps.settingsService.updateUserSettings(interaction.user.id, {
      customPersonality: raw || null,
    });
    await interaction.reply({
      flags: v2EphemeralFlags(),
      components: [
        await renderUserSettingsPage(1, interaction.user.id, interaction.guildId, deps, {
          statusNote: raw ? 'Personal persona updated.' : 'Personal persona cleared.',
        }),
      ],
    });
    panelAutoDeleter.touch(`${interaction.user.id}:${interaction.channelId}`, () =>
      interaction.deleteReply(),
    );
    return;
  }

  if (id === SETTINGS_CUSTOM_IDS.SERVER_PERS_MODAL) {
    const canManageModal = Boolean(
      interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild),
    );
    if (!interaction.guildId || !canManageModal) {
      await interaction.reply({
        flags: v2EphemeralFlags(),
        components: [
          buildErrorCard('You need the **Manage Server** permission to edit server persona.'),
        ],
      });
      return;
    }
    const raw = interaction.fields
      .getTextInputValue(SETTINGS_CUSTOM_IDS.SERVER_PERS_INPUT)
      .trim()
      .slice(0, MAX_PERSONALITY_CHARS);
    await deps.settingsService.updateGuildSettings(interaction.guildId, {
      customPersonality: raw || null,
    });
    await interaction.reply({
      flags: v2EphemeralFlags(),
      components: [
        await renderServerSettingsPage(
          1,
          interaction.guildId,
          interaction.channelId ?? '',
          interaction.user.id,
          deps,
          {
            statusNote: raw ? 'Server persona updated.' : 'Server persona cleared.',
          },
        ),
      ],
    });
    panelAutoDeleter.touch(`${interaction.user.id}:${interaction.channelId}`, () =>
      interaction.deleteReply(),
    );
  }
}
