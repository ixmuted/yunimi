import type { ChatInputCommandInteraction } from 'discord.js';
import type { EffectiveSettingsService } from '../../../../core/settings/effective-settings.service.js';
import {
  formatDateInTimezone,
  isValidIanaTimezone,
} from '../../../../shared/date.helpers.js';
import {
  buildErrorCard,
  buildInfoCard,
  v2EphemeralFlags,
} from '../../../../shared/ui.helpers.js';

export async function handleTimezoneCommand(
  interaction: ChatInputCommandInteraction,
  settingsService: EffectiveSettingsService,
): Promise<void> {
  const input = interaction.options.getString('iana')?.trim();

  if (!input) {
    const user = await settingsService.getUserSettings(interaction.user.id);
    const nowStr = formatDateInTimezone(new Date(), user.timezone);
    await interaction.reply({
      flags: v2EphemeralFlags(),
      components: [
        buildInfoCard(
          'Your Timezone',
          `Timezone: \`${user.timezone}\`\nCurrent local time: **${nowStr}**`,
          'Use /timezone iana:<Zone> to change it.',
        ),
      ],
    });
    return;
  }

  if (!isValidIanaTimezone(input)) {
    await interaction.reply({
      flags: v2EphemeralFlags(),
      components: [
        buildErrorCard(
          `\`${input}\` is not a valid IANA timezone. Examples: \`Asia/Kolkata\`, \`America/New_York\`, \`Europe/London\`, \`UTC\`.`,
        ),
      ],
    });
    return;
  }

  await settingsService.updateUserSettings(interaction.user.id, { timezone: input });
  const nowStr = formatDateInTimezone(new Date(), input);
  await interaction.reply({
    flags: v2EphemeralFlags(),
    components: [
      buildInfoCard(
        'Timezone Updated',
        `Saved timezone: \`${input}\`\nCurrent local time: **${nowStr}**`,
      ),
    ],
  });
}
