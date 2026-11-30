import type { Client } from 'discord.js';
import { DiscordActionsAdapter } from '../adapters/discord/discord-actions.adapter.js';
import type { GeminiFilesAdapter } from '../adapters/gemini/files.adapter.js';
import type { GeminiInteractionsAdapter } from '../adapters/gemini/interactions.adapter.js';
import { MediaSearchAdapter } from '../adapters/http/media-search.adapter.js';
import { MODELS, type ChatModelId } from '../config/models.config.js';
import { DiscordInfoCapabilityPack } from '../core/agent/tools/packs/discord-info.pack.js';
import { DiscordMsgCapabilityPack } from '../core/agent/tools/packs/discord-msg.pack.js';
import { MediaFindCapabilityPack } from '../core/agent/tools/packs/media-find.pack.js';
import { MemoryCapabilityPack } from '../core/agent/tools/packs/memory.pack.js';
import { SummaryCapabilityPack } from '../core/agent/tools/packs/summary.pack.js';
import { TimeScheduleCapabilityPack } from '../core/agent/tools/packs/time-schedule.pack.js';
import { WebSearchCapabilityPack } from '../core/agent/tools/packs/web-search.pack.js';
import { ToolRegistry } from '../core/agent/tools/tool-registry.js';
import type { GuildMemoryService } from '../core/memory/guild-memory.service.js';
import type { MemoryService } from '../core/memory/memory.service.js';
import type { MongoReminderRepository } from '../adapters/mongo/repositories/reminder.repo.js';
import type { DailyQuotaService } from '../core/quota/daily-quota.service.js';
import type { EffectiveSettingsService } from '../core/settings/effective-settings.service.js';
import { SummaryService } from '../core/summary/summary.service.js';

export interface ToolSystemDeps {
  readonly discordClient: Client;
  readonly llmAdapter: GeminiInteractionsAdapter;
  readonly filesAdapter: GeminiFilesAdapter;
  readonly primaryChatModel: ChatModelId;
  readonly giphyApiKey?: string;
  readonly memoryService: MemoryService;
  readonly guildMemoryService: GuildMemoryService;
  readonly settingsService: EffectiveSettingsService;
  readonly reminderRepo: MongoReminderRepository;
  readonly quotaService: DailyQuotaService;
}

/** Instantiates Discord/media adapters, SummaryService, and registers all 7 capability packs. */
export function createToolSystem(deps: ToolSystemDeps): {
  toolRegistry: ToolRegistry;
  giphyEnabled: boolean;
} {
  const discordActions = new DiscordActionsAdapter(deps.discordClient);
  const mediaSearch = new MediaSearchAdapter(deps.giphyApiKey);
  const summaryService = new SummaryService(
    discordActions,
    deps.llmAdapter,
    deps.filesAdapter,
    MODELS.PRIMARY,
  );

  const toolRegistry = new ToolRegistry()
    .register(new MemoryCapabilityPack(deps.memoryService, deps.guildMemoryService))
    .register(new TimeScheduleCapabilityPack(deps.settingsService, deps.reminderRepo))
    .register(new SummaryCapabilityPack(summaryService))
    .register(new DiscordMsgCapabilityPack(discordActions))
    .register(new DiscordInfoCapabilityPack(discordActions))
    .register(new MediaFindCapabilityPack(mediaSearch, deps.quotaService))
    .register(new WebSearchCapabilityPack(deps.llmAdapter));

  return {
    toolRegistry,
    giphyEnabled: mediaSearch.isGiphyConfigured(),
  };
}
