import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelSelectMenuBuilder,
  ChannelType,
  ContainerBuilder,
  MessageFlags,
  ModalBuilder,
  SectionBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  TextDisplayBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type ChannelSelectMenuInteraction,
  type ChatInputCommandInteraction,
  type ModalSubmitInteraction,
} from 'discord.js';
import type { IConversationRepository } from '../../../core/ports/storage.port.js';
import type { DailyQuotaService } from '../../../core/quota/daily-quota.service.js';
import type { EffectiveSettingsService } from '../../../core/settings/effective-settings.service.js';
import { formatUtcResetCountdown, isValidIanaTimezone } from '../../../shared/date.helpers.js';
import { assertManageGuild } from '../../../shared/discord.helpers.js';
import {
  YUNIMI_ACCENT_COLOR,
  buildErrorCard,
  v2EphemeralFlags,
} from '../../../shared/ui.helpers.js';

export const SETTINGS_CUSTOM_IDS = {
  USER_TZ_OPEN: 'yunimi:u:tz_open',
  USER_TZ_MODAL: 'yunimi:u:tz_modal',
  USER_TZ_INPUT: 'yunimi:u:tz_input',
  USER_FMT_TEXT: 'yunimi:u:fmt_text',
  USER_FMT_V2: 'yunimi:u:fmt_v2',
  USER_CONT_TOGGLE: 'yunimi:u:cont_toggle',
  USER_CLEAR_ASK: 'yunimi:u:clear_ask',
  USER_CLEAR_CONFIRM: 'yunimi:u:clear_confirm',

  SERVER_OVERRIDE_TOGGLE: 'yunimi:s:override_toggle',
  SERVER_FMT_TEXT: 'yunimi:s:fmt_text',
  SERVER_FMT_V2: 'yunimi:s:fmt_v2',
  SERVER_ALLOWED_CH: 'yunimi:s:allowed_ch',
  SERVER_CONT_CH: 'yunimi:s:cont_ch',
  SERVER_CLEAR_ASK: 'yunimi:s:clear_ask',
  SERVER_CLEAR_CONFIRM: 'yunimi:s:clear_confirm',
} as const;

export interface SettingsUiDeps {
  settingsService: EffectiveSettingsService;
  quotaService: DailyQuotaService;
  conversationRepo: IConversationRepository;
}

export async function renderUserSettingsContainer(
  userId: string,
  guildId: string | null,
  deps: SettingsUiDeps,
  confirmClear = false,
): Promise<ContainerBuilder> {
  const [user, guild, quota] = await Promise.all([
    deps.settingsService.getUserSettings(userId),
    guildId ? deps.settingsService.getGuildSettings(guildId) : Promise.resolve(null),
    deps.quotaService.getStatus(userId, null),
  ]);

  const lockedByServer = Boolean(guild?.serverOverride);
  const resetText = formatUtcResetCountdown();

  const container = new ContainerBuilder()
    .setAccentColor(YUNIMI_ACCENT_COLOR)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent('### Yunimi — User Settings'),
    )
    .addSeparatorComponents(
      new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true),
    )
    .addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(
          new TextDisplayBuilder().setContent(
            `**Timezone**\nCurrent: \`${user.timezone}\``,
          ),
        )
        .setButtonAccessory(
          new ButtonBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.USER_TZ_OPEN)
            .setLabel('Edit Timezone')
            .setStyle(ButtonStyle.Secondary),
        ),
    )
    .addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(
          new TextDisplayBuilder().setContent(
            `**Continuous Reply**\nStatus: **${user.continuousReply ? 'ON' : 'OFF'}** *(participate without ping in continuous channels)*`,
          ),
        )
        .setButtonAccessory(
          new ButtonBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.USER_CONT_TOGGLE)
            .setLabel(user.continuousReply ? 'Turn OFF' : 'Turn ON')
            .setStyle(user.continuousReply ? ButtonStyle.Success : ButtonStyle.Secondary),
        ),
    )
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `**Response Format**${lockedByServer ? ' *(currently overridden by Server Settings)*' : ''}`,
      ),
    )
    .addActionRowComponents(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(SETTINGS_CUSTOM_IDS.USER_FMT_TEXT)
          .setLabel('Normal Text')
          .setStyle(user.responseFormat === 'text' ? ButtonStyle.Primary : ButtonStyle.Secondary),
        new ButtonBuilder()
          .setCustomId(SETTINGS_CUSTOM_IDS.USER_FMT_V2)
          .setLabel('Card (V2)')
          .setStyle(
            user.responseFormat === 'v2_card' ? ButtonStyle.Primary : ButtonStyle.Secondary,
          ),
      ),
    )
    .addSeparatorComponents(
      new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true),
    )
    .addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(
          new TextDisplayBuilder().setContent(
            `**Daily Quota**\n${quota.userUsed.toLocaleString('en-US')} / ${quota.userLimit.toLocaleString('en-US')} messages today • Resets at 00:00 UTC (in ${resetText})`,
          ),
        )
        .setButtonAccessory(
          new ButtonBuilder()
            .setCustomId(
              confirmClear
                ? SETTINGS_CUSTOM_IDS.USER_CLEAR_CONFIRM
                : SETTINGS_CUSTOM_IDS.USER_CLEAR_ASK,
            )
            .setLabel(confirmClear ? 'Confirm Clear DM Context' : 'Clear My Context')
            .setStyle(ButtonStyle.Danger),
        ),
    );

  return container;
}

export async function renderServerSettingsContainer(
  guildId: string,
  deps: SettingsUiDeps,
  confirmClear = false,
): Promise<ContainerBuilder> {
  const [guild, quota] = await Promise.all([
    deps.settingsService.getGuildSettings(guildId),
    deps.quotaService.getStatus('0', guildId),
  ]);

  const resetText = formatUtcResetCountdown();
  const allowedSummary =
    guild.allowedChannels.length === 0
      ? 'All channels'
      : `${guild.allowedChannels.length} selected`;
  const contSummary =
    guild.continuousChannels.length === 0
      ? 'None'
      : `${guild.continuousChannels.length} selected`;

  const allowedSelect = new ChannelSelectMenuBuilder()
    .setCustomId(SETTINGS_CUSTOM_IDS.SERVER_ALLOWED_CH)
    .setPlaceholder('Allowed Channels (leave empty for all)')
    .setChannelTypes(
      ChannelType.GuildText,
      ChannelType.PublicThread,
      ChannelType.PrivateThread,
    )
    .setMinValues(0)
    .setMaxValues(25);
  if (guild.allowedChannels.length > 0) {
    allowedSelect.setDefaultChannels(guild.allowedChannels.slice(0, 25));
  }

  const contSelect = new ChannelSelectMenuBuilder()
    .setCustomId(SETTINGS_CUSTOM_IDS.SERVER_CONT_CH)
    .setPlaceholder('Continuous Reply Channels (no ping required)')
    .setChannelTypes(
      ChannelType.GuildText,
      ChannelType.PublicThread,
      ChannelType.PrivateThread,
    )
    .setMinValues(0)
    .setMaxValues(25);
  if (guild.continuousChannels.length > 0) {
    contSelect.setDefaultChannels(guild.continuousChannels.slice(0, 25));
  }

  return new ContainerBuilder()
    .setAccentColor(YUNIMI_ACCENT_COLOR)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent('### Yunimi — Server Settings'),
    )
    .addSeparatorComponents(
      new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true),
    )
    .addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(
          new TextDisplayBuilder().setContent(
            `**Server Override**\nStatus: **${guild.serverOverride ? 'ON' : 'OFF'}** *(enforce server response format over user preference)*`,
          ),
        )
        .setButtonAccessory(
          new ButtonBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.SERVER_OVERRIDE_TOGGLE)
            .setLabel(guild.serverOverride ? 'Turn OFF' : 'Turn ON')
            .setStyle(guild.serverOverride ? ButtonStyle.Success : ButtonStyle.Secondary),
        ),
    )
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent('**Default Response Format**'),
    )
    .addActionRowComponents(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(SETTINGS_CUSTOM_IDS.SERVER_FMT_TEXT)
          .setLabel('Normal Text')
          .setStyle(guild.responseFormat === 'text' ? ButtonStyle.Primary : ButtonStyle.Secondary),
        new ButtonBuilder()
          .setCustomId(SETTINGS_CUSTOM_IDS.SERVER_FMT_V2)
          .setLabel('Card (V2)')
          .setStyle(
            guild.responseFormat === 'v2_card' ? ButtonStyle.Primary : ButtonStyle.Secondary,
          ),
      ),
    )
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `**Allowed Channels:** ${allowedSummary}\n**Continuous Channels:** ${contSummary}`,
      ),
    )
    .addActionRowComponents(
      new ActionRowBuilder<ChannelSelectMenuBuilder>().addComponents(allowedSelect),
    )
    .addActionRowComponents(
      new ActionRowBuilder<ChannelSelectMenuBuilder>().addComponents(contSelect),
    )
    .addSeparatorComponents(
      new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true),
    )
    .addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(
          new TextDisplayBuilder().setContent(
            `**Server Daily Quota**\n${(quota.guildUsed ?? 0).toLocaleString('en-US')} / ${(quota.guildLimit ?? 1000).toLocaleString('en-US')} messages today • Resets at 00:00 UTC (in ${resetText})`,
          ),
        )
        .setButtonAccessory(
          new ButtonBuilder()
            .setCustomId(
              confirmClear
                ? SETTINGS_CUSTOM_IDS.SERVER_CLEAR_CONFIRM
                : SETTINGS_CUSTOM_IDS.SERVER_CLEAR_ASK,
            )
            .setLabel(confirmClear ? 'Confirm Clear Server Context' : 'Clear Server Context')
            .setStyle(ButtonStyle.Danger),
        ),
    );
}

export async function handleSettingsButton(
  interaction: ButtonInteraction,
  deps: SettingsUiDeps,
): Promise<void> {
  const id = interaction.customId;

  if (id === SETTINGS_CUSTOM_IDS.USER_TZ_OPEN) {
    const user = await deps.settingsService.getUserSettings(interaction.user.id);
    const modal = new ModalBuilder()
      .setCustomId(SETTINGS_CUSTOM_IDS.USER_TZ_MODAL)
      .setTitle('Set Your Timezone')
      .addComponents(
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.USER_TZ_INPUT)
            .setLabel('IANA Timezone (e.g. Asia/Kolkata, UTC)')
            .setStyle(TextInputStyle.Short)
            .setValue(user.timezone)
            .setRequired(true),
        ),
      );
    await interaction.showModal(modal);
    return;
  }

  if (id.startsWith('yunimi:u:')) {
    if (id === SETTINGS_CUSTOM_IDS.USER_FMT_TEXT) {
      await deps.settingsService.updateUserSettings(interaction.user.id, {
        responseFormat: 'text',
      });
    } else if (id === SETTINGS_CUSTOM_IDS.USER_FMT_V2) {
      await deps.settingsService.updateUserSettings(interaction.user.id, {
        responseFormat: 'v2_card',
      });
    } else if (id === SETTINGS_CUSTOM_IDS.USER_CONT_TOGGLE) {
      const curr = await deps.settingsService.getUserSettings(interaction.user.id);
      await deps.settingsService.updateUserSettings(interaction.user.id, {
        continuousReply: !curr.continuousReply,
      });
    } else if (id === SETTINGS_CUSTOM_IDS.USER_CLEAR_ASK) {
      const container = await renderUserSettingsContainer(
        interaction.user.id,
        interaction.guildId,
        deps,
        true,
      );
      await interaction.update({ components: [container] });
      return;
    } else if (id === SETTINGS_CUSTOM_IDS.USER_CLEAR_CONFIRM) {
      await deps.conversationRepo.clear(`dm:${interaction.user.id}`);
    }

    const container = await renderUserSettingsContainer(
      interaction.user.id,
      interaction.guildId,
      deps,
      false,
    );
    await interaction.update({ components: [container] });
    return;
  }

  if (id.startsWith('yunimi:s:')) {
    if (!interaction.guildId || !assertManageGuild(interaction)) {
      await interaction.reply({
        flags: v2EphemeralFlags(),
        components: [buildErrorCard('You need the **Manage Server** permission to edit Server Settings.')],
      });
      return;
    }

    if (id === SETTINGS_CUSTOM_IDS.SERVER_OVERRIDE_TOGGLE) {
      const curr = await deps.settingsService.getGuildSettings(interaction.guildId);
      await deps.settingsService.updateGuildSettings(interaction.guildId, {
        serverOverride: !curr.serverOverride,
      });
    } else if (id === SETTINGS_CUSTOM_IDS.SERVER_FMT_TEXT) {
      await deps.settingsService.updateGuildSettings(interaction.guildId, {
        responseFormat: 'text',
      });
    } else if (id === SETTINGS_CUSTOM_IDS.SERVER_FMT_V2) {
      await deps.settingsService.updateGuildSettings(interaction.guildId, {
        responseFormat: 'v2_card',
      });
    } else if (id === SETTINGS_CUSTOM_IDS.SERVER_CLEAR_ASK) {
      const container = await renderServerSettingsContainer(interaction.guildId, deps, true);
      await interaction.update({ components: [container] });
      return;
    } else if (id === SETTINGS_CUSTOM_IDS.SERVER_CLEAR_CONFIRM) {
      await deps.conversationRepo.clearByPrefix(`guild:${interaction.guildId}:`);
    }

    const container = await renderServerSettingsContainer(interaction.guildId, deps, false);
    await interaction.update({ components: [container] });
  }
}

export async function handleSettingsChannelSelect(
  interaction: ChannelSelectMenuInteraction,
  deps: SettingsUiDeps,
): Promise<void> {
  if (!interaction.guildId || !assertManageGuild(interaction)) {
    await interaction.reply({
      flags: v2EphemeralFlags(),
      components: [buildErrorCard('You need the **Manage Server** permission to update channels.')],
    });
    return;
  }

  if (interaction.customId === SETTINGS_CUSTOM_IDS.SERVER_ALLOWED_CH) {
    await deps.settingsService.updateGuildSettings(interaction.guildId, {
      allowedChannels: interaction.values,
    });
  } else if (interaction.customId === SETTINGS_CUSTOM_IDS.SERVER_CONT_CH) {
    await deps.settingsService.updateGuildSettings(interaction.guildId, {
      continuousChannels: interaction.values,
    });
  }

  const container = await renderServerSettingsContainer(interaction.guildId, deps, false);
  await interaction.update({ components: [container] });
}

export async function handleSettingsModalSubmit(
  interaction: ModalSubmitInteraction,
  deps: SettingsUiDeps,
): Promise<void> {
  if (interaction.customId !== SETTINGS_CUSTOM_IDS.USER_TZ_MODAL) return;

  const rawTz = interaction.fields.getTextInputValue(SETTINGS_CUSTOM_IDS.USER_TZ_INPUT).trim();
  if (!isValidIanaTimezone(rawTz)) {
    await interaction.reply({
      flags: v2EphemeralFlags(),
      components: [
        buildErrorCard(
          `\`${rawTz}\` is not a valid IANA timezone. Examples: \`Asia/Kolkata\`, \`America/New_York\`, \`UTC\`.`,
        ),
      ],
    });
    return;
  }

  await deps.settingsService.updateUserSettings(interaction.user.id, { timezone: rawTz });
  const container = await renderUserSettingsContainer(
    interaction.user.id,
    interaction.guildId,
    deps,
    false,
  );
  await interaction.reply({
    flags: v2EphemeralFlags(),
    components: [container],
  });
}

export async function replyWithSettingsPanel(
  interaction: ChatInputCommandInteraction,
  scope: 'user' | 'server',
  deps: SettingsUiDeps,
): Promise<void> {
  if (scope === 'server') {
    if (!interaction.guildId) {
      await interaction.reply({
        flags: v2EphemeralFlags(),
        components: [buildErrorCard('Server Settings can only be used inside a server.')],
      });
      return;
    }
    if (!assertManageGuild(interaction)) {
      await interaction.reply({
        flags: v2EphemeralFlags(),
        components: [buildErrorCard('You need the **Manage Server** permission to edit Server Settings.')],
      });
      return;
    }
    const container = await renderServerSettingsContainer(interaction.guildId, deps, false);
    await interaction.reply({
      flags: v2EphemeralFlags(),
      components: [container],
    });
    return;
  }

  const container = await renderUserSettingsContainer(
    interaction.user.id,
    interaction.guildId,
    deps,
    false,
  );
  await interaction.reply({
    flags: v2EphemeralFlags(),
    components: [container],
  });
}
