import { Events, MessageFlags, type Client, type Interaction } from 'discord.js';
import type { MessageOrchestrator } from '../../../core/pipeline/message-orchestrator.js';
import { logger } from '../../../shared/logger.js';
import { buildErrorCard, v2EphemeralFlags } from '../../../shared/ui.helpers.js';
import { handleAskCommand } from '../commands/ask/handler.js';
import type { DiscordStreamPresenter } from '../presenters/stream-presenter.js';
import { handleSettingsCommand } from '../commands/settings/handler.js';
import {
  handleSettingsButton,
  handleSettingsChannelSelect,
  handleSettingsModalSubmit,
  type SettingsUiDeps,
} from '../components/settings-v2.ui.js';

export interface InteractionCreateDeps {
  ownerGuildId: string | ReadonlySet<string>;
  ownerUserId?: string | ReadonlySet<string>;
  orchestrator: MessageOrchestrator;
  settingsUiDeps: SettingsUiDeps;
  presenter?: DiscordStreamPresenter;
}

export function registerInteractionCreateEvent(
  client: Client,
  deps: InteractionCreateDeps,
): void {
  client.on(Events.InteractionCreate, (interaction: Interaction) => {
    void routeInteraction(interaction, deps);
  });
}

async function routeInteraction(
  interaction: Interaction,
  deps: InteractionCreateDeps,
): Promise<void> {
  try {
    if (interaction.isChatInputCommand()) {
      switch (interaction.commandName) {
        case 'ask':
          await handleAskCommand(interaction, deps.orchestrator, deps.ownerGuildId, deps.presenter, deps.ownerUserId);
          return;
        case 'settings':
          await handleSettingsCommand(interaction, deps.settingsUiDeps);
          return;
        default:
          return;
      }
    }

    if (interaction.isButton()) {
      await handleSettingsButton(interaction, deps.settingsUiDeps);
      return;
    }

    if (interaction.isChannelSelectMenu()) {
      await handleSettingsChannelSelect(interaction, deps.settingsUiDeps);
      return;
    }

    if (interaction.isModalSubmit()) {
      await handleSettingsModalSubmit(interaction, deps.settingsUiDeps);
    }
  } catch (err) {
    logger.error({ err, interactionId: interaction.id }, 'Unhandled interaction error');
    if (interaction.isRepliable()) {
      if (!interaction.replied && !interaction.deferred) {
        await interaction
          .reply({
            flags: v2EphemeralFlags(),
            components: [buildErrorCard('Something went wrong handling that interaction.')],
          })
          .catch(() => undefined);
      } else if (interaction.deferred && !interaction.replied) {
        await interaction
          .editReply({
            flags: MessageFlags.IsComponentsV2,
            components: [buildErrorCard('Something went wrong handling that interaction.')],
          })
          .catch(() => undefined);
      }
    }
  }
}
