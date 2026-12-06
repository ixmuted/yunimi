import {
  MessageFlags,
  PermissionFlagsBits,
  type ChannelSelectMenuInteraction,
  type ModalSubmitInteraction,
} from 'discord.js';
import { verifyCustomApiKey } from '../../../../shared/api-key-validator.js';
import { isValidIanaTimezone } from '../../../../shared/date.helpers.js';
import { assertManageGuild } from '../../../../shared/discord.helpers.js';
import { buildErrorCard, v2EphemeralFlags } from '../../../../shared/ui.helpers.js';
import {
  MAX_PERSONALITY_CHARS,
  SETTINGS_CUSTOM_IDS,
  panelAutoDeleter,
  type SettingsUiDeps,
} from './settings.helpers.js';
import { renderServerSettingsPage, renderUserSettingsPage } from './settings.views.js';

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

  if (id === SETTINGS_CUSTOM_IDS.USER_KEY_MODAL) {
    const isOwnerServer = Boolean(
      interaction.guildId && deps.ownerGuildIds?.has(interaction.guildId),
    );
    const isOwnerUser = Boolean(deps.ownerUserIds?.has(interaction.user.id));
    const hasOwnerAccess = isOwnerServer || isOwnerUser;

    const groqRaw = interaction.fields
      .getTextInputValue(SETTINGS_CUSTOM_IDS.USER_KEY_GROQ_INPUT)
      .trim()
      .slice(0, 256);
    let geminiRaw = '';
    if (hasOwnerAccess) {
      try {
        geminiRaw = interaction.fields
          .getTextInputValue(SETTINGS_CUSTOM_IDS.USER_KEY_GEMINI_INPUT)
          .trim()
          .slice(0, 256);
      } catch {
        geminiRaw = '';
      }
    }

    // Defer before live provider verification so Discord's 3s interaction window is never exceeded
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const [groqCheck, geminiCheck] = await Promise.all([
      verifyCustomApiKey('groq', groqRaw),
      hasOwnerAccess ? verifyCustomApiKey('gemini', geminiRaw) : Promise.resolve({ ok: true, error: undefined }),
    ]);

    const validationErrors = [groqCheck.error, geminiCheck.error].filter(Boolean);
    if (validationErrors.length > 0) {
      await interaction.editReply({
        flags: MessageFlags.IsComponentsV2,
        components: [buildErrorCard(validationErrors.join('\n'))],
      });
      return;
    }

    await deps.settingsService.updateUserSettings(interaction.user.id, {
      customGroqApiKey: groqRaw || null,
      ...(hasOwnerAccess ? { customGeminiApiKey: geminiRaw || null } : {}),
    });
    const statusNote =
      groqRaw || geminiRaw
        ? 'Custom API key verified, encrypted (RSA-2048), and saved.'
        : 'Custom API keys cleared — using global keys.';
    await interaction.editReply({
      flags: MessageFlags.IsComponentsV2,
      components: [
        await renderUserSettingsPage(1, interaction.user.id, interaction.guildId, deps, {
          statusNote,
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
