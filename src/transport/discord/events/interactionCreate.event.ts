import { Events, type Client, type Interaction } from 'discord.js';
import type { GuildMemoryService } from '../../../core/memory/guild-memory.service.js';
import type { MemoryService } from '../../../core/memory/memory.service.js';
import type { MessageOrchestrator } from '../../../core/pipeline/message-orchestrator.js';
import type { EffectiveSettingsService } from '../../../core/settings/effective-settings.service.js';
import type { SummaryService } from '../../../core/summary/summary.service.js';
import { logger } from '../../../shared/logger.js';
import { buildErrorCard, v2EphemeralFlags } from '../../../shared/ui.helpers.js';
import { handleAskCommand } from '../commands/ask/handler.js';
import { handleMemoryCommand } from '../commands/memory/handler.js';
import { handleServerMemoryCommand } from '../commands/server-memory/handler.js';
import { handleSettingsCommand } from '../commands/settings/handler.js';
import { handleSummaryCommand } from '../commands/summary/handler.js';
import { handleTimezoneCommand } from '../commands/timezone/handler.js';
import {
  handleSettingsButton,
  handleSettingsChannelSelect,
  handleSettingsModalSubmit,
  type SettingsUiDeps,
} from '../components/settings-v2.ui.js';

export interface InteractionCreateDeps {
  ownerGuildId: string;
  orchestrator: MessageOrchestrator;
  settingsService: EffectiveSettingsService;
  settingsUiDeps: SettingsUiDeps;
  memoryService?: MemoryService;
  guildMemoryService?: GuildMemoryService;
  summaryService?: SummaryService;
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
          await handleAskCommand(interaction, deps.orchestrator, deps.ownerGuildId);
          return;
        case 'timezone':
          await handleTimezoneCommand(interaction, deps.settingsService);
          return;
        case 'settings':
          await handleSettingsCommand(interaction, deps.settingsUiDeps);
          return;
        case 'memory':
          if (deps.memoryService) {
            await handleMemoryCommand(interaction, deps.memoryService);
          }
          return;
        case 'server-memory':
          if (deps.guildMemoryService) {
            await handleServerMemoryCommand(interaction, deps.guildMemoryService);
          }
          return;
        case 'summary':
          if (deps.summaryService) {
            await handleSummaryCommand(interaction, deps.summaryService);
          }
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
    if (interaction.isRepliable() && !interaction.replied && !interaction.deferred) {
      await interaction
        .reply({
          flags: v2EphemeralFlags(),
          components: [buildErrorCard('Something went wrong handling that interaction.')],
        })
        .catch(() => undefined);
    }
  }
}
