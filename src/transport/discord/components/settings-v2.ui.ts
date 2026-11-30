import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelSelectMenuBuilder,
  ChannelType,
  ContainerBuilder,
  ModalBuilder,
  PermissionFlagsBits,
  SectionBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  TextDisplayBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type ChannelSelectMenuInteraction,
  type ChatInputCommandInteraction,
  type MessageActionRowComponentBuilder,
  type ModalSubmitInteraction,
} from 'discord.js';
import { LIMITS } from '../../../config/limits.config.js';
import type { GuildMemoryService } from '../../../core/memory/guild-memory.service.js';
import type { MemoryService } from '../../../core/memory/memory.service.js';
import { buildConversationKey } from '../../../core/pipeline/message-orchestrator.js';
import type { MemoryContext } from '../../../core/ports/memory.port.js';
import type {
  ConversationMessage,
  IConversationRepository,
} from '../../../core/ports/storage.port.js';
import type { DailyQuotaService } from '../../../core/quota/daily-quota.service.js';
import type { EffectiveSettingsService } from '../../../core/settings/effective-settings.service.js';
import { formatUtcResetCountdown, isValidIanaTimezone } from '../../../shared/date.helpers.js';
import { assertManageGuild } from '../../../shared/discord.helpers.js';
import { LruCache } from '../../../shared/lru-cache.js';
import { truncateText } from '../../../shared/text.helpers.js';
import {
  YUNIMI_ACCENT_COLOR,
  buildErrorCard,
  v2EphemeralFlags,
} from '../../../shared/ui.helpers.js';

export const SETTINGS_CUSTOM_IDS = {
  // Navigation
  NAV_MAIN: 'yunimi:nav:main',
  NAV_USER_FIRST: 'yunimi:nav:u_first',
  NAV_USER_P1: 'yunimi:nav:u_p1',
  NAV_USER_P2: 'yunimi:nav:u_p2',
  NAV_USER_P3: 'yunimi:nav:u_p3',
  NAV_USER_LAST: 'yunimi:nav:u_last',

  NAV_SERVER_FIRST: 'yunimi:nav:s_first',
  NAV_SERVER_P1: 'yunimi:nav:s_p1',
  NAV_SERVER_P2: 'yunimi:nav:s_p2',
  NAV_SERVER_P3: 'yunimi:nav:s_p3',
  NAV_SERVER_LAST: 'yunimi:nav:s_last',

  // User actions
  USER_TZ_OPEN: 'yunimi:u:tz_open',
  USER_TZ_MODAL: 'yunimi:u:tz_modal',
  USER_TZ_INPUT: 'yunimi:u:tz_input',
  USER_PERS_OPEN: 'yunimi:u:pers_open',
  USER_PERS_MODAL: 'yunimi:u:pers_modal',
  USER_PERS_INPUT: 'yunimi:u:pers_input',
  USER_PERS_CLEAR: 'yunimi:u:pers_clear',
  USER_FMT_TEXT: 'yunimi:u:fmt_text',
  USER_FMT_V2: 'yunimi:u:fmt_v2',
  USER_CONT_TOGGLE: 'yunimi:u:cont_toggle',
  USER_MEM_TOGGLE: 'yunimi:u:mem_toggle',
  USER_MEM_VIEW: 'yunimi:u:mem_view',
  USER_DOWNLOAD_HIST: 'yunimi:u:dl_hist',
  USER_MEM_WIPE_ASK: 'yunimi:u:mem_wipe_ask',
  USER_MEM_WIPE_CONFIRM: 'yunimi:u:mem_wipe_confirm',
  USER_CLEAR_ASK: 'yunimi:u:clear_ask',
  USER_CLEAR_CONFIRM: 'yunimi:u:clear_confirm',

  // Server actions
  SERVER_OVERRIDE_TOGGLE: 'yunimi:s:override_toggle',
  SERVER_PERS_OPEN: 'yunimi:s:pers_open',
  SERVER_PERS_MODAL: 'yunimi:s:pers_modal',
  SERVER_PERS_INPUT: 'yunimi:s:pers_input',
  SERVER_PERS_CLEAR: 'yunimi:s:pers_clear',
  SERVER_MEM_TOGGLE: 'yunimi:s:mem_toggle',
  SERVER_MEM_VIEW: 'yunimi:s:mem_view',
  SERVER_HISTORY_TOGGLE: 'yunimi:s:history_toggle',
  SERVER_DOWNLOAD_HIST: 'yunimi:s:dl_hist',
  SERVER_MEM_CLEAR_ASK: 'yunimi:s:mem_clear_ask',
  SERVER_MEM_CLEAR_CONFIRM: 'yunimi:s:mem_clear_confirm',
  SERVER_FMT_TEXT: 'yunimi:s:fmt_text',
  SERVER_FMT_V2: 'yunimi:s:fmt_v2',
  SERVER_ALLOWED_CH: 'yunimi:s:allowed_ch',
  SERVER_ALL_CH: 'yunimi:s:all_ch',
  SERVER_CONT_CH: 'yunimi:s:cont_ch',
  SERVER_TOGGLE_THIS_CONT_CH: 'yunimi:s:toggle_this_cont_ch',
  SERVER_CLEAR_ASK: 'yunimi:s:clear_ask',
  SERVER_CLEAR_CONFIRM: 'yunimi:s:clear_confirm',
} as const;

export interface SettingsUiDeps {
  settingsService: EffectiveSettingsService;
  quotaService: DailyQuotaService;
  conversationRepo: IConversationRepository;
  memoryService?: MemoryService;
  guildMemoryService?: GuildMemoryService;
}

const TOTAL_USER_PAGES = 3;
const TOTAL_SERVER_PAGES = 3;
const PANEL_AUTO_DELETE_MS = 5 * 60_000;
const MAX_TRACKED_PANELS = 250;
const MAX_PERSONALITY_CHARS = 500;
const MAX_EXPORT_BYTES = 48 * 1024;
const EXPORT_COOLDOWN_MS = 15_000;

/**
 * Bounded auto-delete manager for settings panels (max 250 panels, .unref() timers).
 * Safe for 1k+ concurrent live users: evicts oldest timer on cap and resets TTL on clicks.
 */
class SettingsPanelAutoDeleter {
  private readonly timers = new Map<string, NodeJS.Timeout>();

  touch(
    panelKey: string,
    deleteFn: () => Promise<unknown>,
  ): void {
    const existing = this.timers.get(panelKey);
    if (existing) {
      clearTimeout(existing);
      this.timers.delete(panelKey);
    }

    if (this.timers.size >= MAX_TRACKED_PANELS) {
      const oldestKey = this.timers.keys().next().value as string | undefined;
      if (oldestKey !== undefined) {
        const oldestTimer = this.timers.get(oldestKey);
        if (oldestTimer) clearTimeout(oldestTimer);
        this.timers.delete(oldestKey);
      }
    }

    const timer = setTimeout(() => {
      this.timers.delete(panelKey);
      void deleteFn().catch(() => undefined);
    }, PANEL_AUTO_DELETE_MS);
    timer.unref();
    this.timers.set(panelKey, timer);
  }
}

const panelAutoDeleter = new SettingsPanelAutoDeleter();
const downloadCooldowns = new LruCache<string, number>(1_000, EXPORT_COOLDOWN_MS);

function formatHistoryExport(title: string, messages: readonly ConversationMessage[]): Buffer {
  const header = `Yunimi Conversation Export — ${title}\nExported: ${new Date().toISOString()}\nMessages: ${messages.length}\n${'='.repeat(60)}\n\n`;
  const lines = messages.map((m) => {
    const ts = m.timestamp instanceof Date ? m.timestamp.toISOString() : String(m.timestamp);
    const who = m.role === 'model' ? 'Yunimi' : (m.authorName ?? m.authorId ?? 'User');
    return `[${ts}] ${who}:\n${m.content}\n`;
  });
  const text = `${header}${lines.join('\n')}`;
  const buf = Buffer.from(text, 'utf8');
  return buf.byteLength > MAX_EXPORT_BYTES ? buf.subarray(0, MAX_EXPORT_BYTES) : buf;
}

function toggleAccessory(customId: string, enabled: boolean): ButtonBuilder {
  return new ButtonBuilder()
    .setCustomId(customId)
    .setLabel(enabled ? 'Enabled' : 'Disabled')
    .setStyle(enabled ? ButtonStyle.Success : ButtonStyle.Danger);
}

function divider(): SeparatorBuilder {
  return new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true);
}

function buildNavRow(
  scope: 'user' | 'server',
  page: 1 | 2 | 3,
): ActionRowBuilder<MessageActionRowComponentBuilder> {
  const total = scope === 'user' ? TOTAL_USER_PAGES : TOTAL_SERVER_PAGES;
  const isFirst = page === 1;
  const isLast = page === total;

  const firstId =
    scope === 'user' ? SETTINGS_CUSTOM_IDS.NAV_USER_FIRST : SETTINGS_CUSTOM_IDS.NAV_SERVER_FIRST;
  const lastId =
    scope === 'user' ? SETTINGS_CUSTOM_IDS.NAV_USER_LAST : SETTINGS_CUSTOM_IDS.NAV_SERVER_LAST;

  const pageId = (p: number): string => {
    if (scope === 'user') {
      if (p <= 1) return SETTINGS_CUSTOM_IDS.NAV_USER_P1;
      if (p === 2) return SETTINGS_CUSTOM_IDS.NAV_USER_P2;
      return SETTINGS_CUSTOM_IDS.NAV_USER_P3;
    }
    if (p <= 1) return SETTINGS_CUSTOM_IDS.NAV_SERVER_P1;
    if (p === 2) return SETTINGS_CUSTOM_IDS.NAV_SERVER_P2;
    return SETTINGS_CUSTOM_IDS.NAV_SERVER_P3;
  };

  const prevId = isFirst ? SETTINGS_CUSTOM_IDS.NAV_MAIN : pageId(page - 1);
  const nextId = isLast ? `${scope}:noop_next` : pageId(page + 1);

  return new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(firstId)
      .setLabel('<<')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(isFirst),
    new ButtonBuilder()
      .setCustomId(prevId)
      .setLabel('<')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(nextId)
      .setLabel('>')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(isLast),
    new ButtonBuilder()
      .setCustomId(lastId)
      .setLabel('>>')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(isLast),
  );
}

export function renderMainSettingsHub(canManageGuild: boolean): ContainerBuilder {
  const container = new ContainerBuilder()
    .setAccentColor(YUNIMI_ACCENT_COLOR)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        '### Yunimi Settings\nChoose a panel below to customize your personal or server preferences.',
      ),
    )
    .addSeparatorComponents(divider())
    .addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(
          new TextDisplayBuilder().setContent(
            '**User Settings**\nResponse format, timezone, custom personality, continuous reply, memory, and history.',
          ),
        )
        .setButtonAccessory(
          new ButtonBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.NAV_USER_P1)
            .setLabel('Open')
            .setStyle(ButtonStyle.Primary),
        ),
    );

  if (canManageGuild) {
    container
      .addSeparatorComponents(divider())
      .addSectionComponents(
        new SectionBuilder()
          .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
              '**Server Settings**\nServer overrides, server personality, channels, server-wide history & memory, and exports.',
            ),
          )
          .setButtonAccessory(
            new ButtonBuilder()
              .setCustomId(SETTINGS_CUSTOM_IDS.NAV_SERVER_P1)
              .setLabel('Open')
              .setStyle(ButtonStyle.Secondary),
          ),
      );
  }

  container
    .addSeparatorComponents(divider())
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        '-# Changes are saved automatically • Panel auto-closes after 5 min of inactivity.',
      ),
    );

  return container;
}

export async function renderUserSettingsPage(
  page: 1 | 2 | 3,
  userId: string,
  guildId: string | null,
  deps: SettingsUiDeps,
  opts: { confirmClear?: boolean; confirmMemWipe?: boolean; statusNote?: string } = {},
): Promise<ContainerBuilder> {
  const [user, guild, quota] = await Promise.all([
    deps.settingsService.getUserSettings(userId),
    guildId ? deps.settingsService.getGuildSettings(guildId) : Promise.resolve(null),
    deps.quotaService.getStatus(userId, null),
  ]);

  const lockedByServer = Boolean(guild?.serverOverride);
  const container = new ContainerBuilder()
    .setAccentColor(YUNIMI_ACCENT_COLOR)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `### User Settings  •  Page ${page} of ${TOTAL_USER_PAGES}`,
      ),
    )
    .addSeparatorComponents(divider());

  if (page === 1) {
    const persPreview = user.customPersonality
      ? `Active: \`${truncateText(user.customPersonality, 90)}\``
      : 'Default Yunimi personality';
    container
      .addSectionComponents(
        new SectionBuilder()
          .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
              `**Timezone**\nCurrent: \`${user.timezone}\` *(used for clock, reminders, and birthdays)*`,
            ),
          )
          .setButtonAccessory(
            new ButtonBuilder()
              .setCustomId(SETTINGS_CUSTOM_IDS.USER_TZ_OPEN)
              .setLabel('Edit Timezone')
              .setStyle(ButtonStyle.Secondary),
          ),
      )
      .addSeparatorComponents(divider())
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          `**Custom Personality**${lockedByServer && guild?.customPersonality ? ' *(overridden by Server Settings)*' : ''}\n${persPreview}`,
        ),
      )
      .addActionRowComponents(
        new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.USER_PERS_OPEN)
            .setLabel(user.customPersonality ? 'Edit Personality' : 'Set Personality')
            .setStyle(ButtonStyle.Secondary),
          new ButtonBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.USER_PERS_CLEAR)
            .setLabel('Reset')
            .setStyle(ButtonStyle.Danger)
            .setDisabled(!user.customPersonality),
        ),
      )
      .addSeparatorComponents(divider())
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          `**Response Format**${lockedByServer ? ' *(overridden by Server Settings)*' : ''}\nNormal Text sends standard chat messages; Card (V2) wraps replies in a green container.`,
        ),
      )
      .addActionRowComponents(
        new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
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
      );
  } else if (page === 2) {
    container
      .addSectionComponents(
        new SectionBuilder()
          .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
              '**Continuous Reply**\nChat with Yunimi in any allowed channel without needing to `@mention` every message.',
            ),
          )
          .setButtonAccessory(
            toggleAccessory(SETTINGS_CUSTOM_IDS.USER_CONT_TOGGLE, user.continuousReply),
          ),
      )
      .addSeparatorComponents(divider())
      .addSectionComponents(
        new SectionBuilder()
          .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
              '**Long-Term Memory**\nOpt-in personal profile, preferences, and relationship recall across sessions.',
            ),
          )
          .setButtonAccessory(
            toggleAccessory(SETTINGS_CUSTOM_IDS.USER_MEM_TOGGLE, user.memoryEnabled),
          ),
      )
      .addSectionComponents(
        new SectionBuilder()
          .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
              '**Saved Memory**\nInspect your current profile card and active personal facts.',
            ),
          )
          .setButtonAccessory(
            new ButtonBuilder()
              .setCustomId(SETTINGS_CUSTOM_IDS.USER_MEM_VIEW)
              .setLabel('View')
              .setStyle(ButtonStyle.Secondary),
          ),
      );
  } else {
    const resetText = formatUtcResetCountdown();
    container
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          `**Daily Usage Quota**\n${quota.userUsed.toLocaleString('en-US')} / ${quota.userLimit.toLocaleString('en-US')} messages today • Resets at 00:00 UTC (in ${resetText})`,
        ),
      )
      .addSeparatorComponents(divider())
      .addSectionComponents(
        new SectionBuilder()
          .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
              '**Download DM History**\nExport your recent DM conversation window as a `.txt` file.',
            ),
          )
          .setButtonAccessory(
            new ButtonBuilder()
              .setCustomId(SETTINGS_CUSTOM_IDS.USER_DOWNLOAD_HIST)
              .setLabel('Download')
              .setStyle(ButtonStyle.Secondary),
          ),
      )
      .addSectionComponents(
        new SectionBuilder()
          .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
              '**Clear DM Context**\nClears recent DM conversation history with Yunimi.',
            ),
          )
          .setButtonAccessory(
            new ButtonBuilder()
              .setCustomId(
                opts.confirmClear
                  ? SETTINGS_CUSTOM_IDS.USER_CLEAR_CONFIRM
                  : SETTINGS_CUSTOM_IDS.USER_CLEAR_ASK,
              )
              .setLabel(opts.confirmClear ? 'Confirm Clear' : 'Clear DM')
              .setStyle(ButtonStyle.Danger),
          ),
      )
      .addSectionComponents(
        new SectionBuilder()
          .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
              '**Wipe Personal Memory**\nPermanently deletes all saved long-term facts and profile data.',
            ),
          )
          .setButtonAccessory(
            new ButtonBuilder()
              .setCustomId(
                opts.confirmMemWipe
                  ? SETTINGS_CUSTOM_IDS.USER_MEM_WIPE_CONFIRM
                  : SETTINGS_CUSTOM_IDS.USER_MEM_WIPE_ASK,
              )
              .setLabel(opts.confirmMemWipe ? 'Confirm Wipe' : 'Wipe Memory')
              .setStyle(ButtonStyle.Danger),
          ),
      );
  }

  if (opts.statusNote) {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(`-# ${opts.statusNote}`));
  }

  container.addSeparatorComponents(divider()).addActionRowComponents(buildNavRow('user', page));
  return container;
}

export async function renderServerSettingsPage(
  page: 1 | 2 | 3,
  guildId: string,
  channelId: string,
  userId: string,
  deps: SettingsUiDeps,
  opts: { confirmClear?: boolean; confirmServerMemClear?: boolean; statusNote?: string } = {},
): Promise<ContainerBuilder> {
  const [guild, quota] = await Promise.all([
    deps.settingsService.getGuildSettings(guildId),
    deps.quotaService.getStatus(userId, guildId),
  ]);

  const container = new ContainerBuilder()
    .setAccentColor(YUNIMI_ACCENT_COLOR)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `### Server Settings  •  Page ${page} of ${TOTAL_SERVER_PAGES}`,
      ),
    )
    .addSeparatorComponents(divider());

  if (page === 1) {
    const persPreview = guild.customPersonality
      ? `Active: \`${truncateText(guild.customPersonality, 90)}\``
      : 'Default Yunimi personality';
    container
      .addSectionComponents(
        new SectionBuilder()
          .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
              '**Server Override**\nForce this server’s response format & custom personality for all members here.',
            ),
          )
          .setButtonAccessory(
            toggleAccessory(SETTINGS_CUSTOM_IDS.SERVER_OVERRIDE_TOGGLE, guild.serverOverride),
          ),
      )
      .addSeparatorComponents(divider())
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(`**Server Personality**\n${persPreview}`),
      )
      .addActionRowComponents(
        new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.SERVER_PERS_OPEN)
            .setLabel(guild.customPersonality ? 'Edit Personality' : 'Set Personality')
            .setStyle(ButtonStyle.Secondary),
          new ButtonBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.SERVER_PERS_CLEAR)
            .setLabel('Reset')
            .setStyle(ButtonStyle.Danger)
            .setDisabled(!guild.customPersonality),
        ),
      )
      .addSeparatorComponents(divider())
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          '**Default Response Format**\nChoose how Yunimi formats replies in this server.',
        ),
      )
      .addActionRowComponents(
        new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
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
      );
  } else if (page === 2) {
    const allowedText =
      guild.allowedChannels.length > 0
        ? guild.allowedChannels.map((id) => `<#${id}>`).join(', ')
        : 'All text channels';
    const contText =
      guild.continuousChannels.length > 0
        ? guild.continuousChannels.map((id) => `<#${id}>`).join(', ')
        : 'None';
    const thisChannelContinuous = guild.continuousChannels.includes(channelId);

    container
      .addSectionComponents(
        new SectionBuilder()
          .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
              `**This Channel Continuous Reply** (<#${channelId}>)\nWhen enabled, Yunimi replies to everyone in this channel without needing a ping.`,
            ),
          )
          .setButtonAccessory(
            toggleAccessory(
              SETTINGS_CUSTOM_IDS.SERVER_TOGGLE_THIS_CONT_CH,
              thisChannelContinuous,
            ),
          ),
      )
      .addSeparatorComponents(divider())
      .addSectionComponents(
        new SectionBuilder()
          .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(`**Allowed Channels**\nCurrent: ${allowedText}`),
          )
          .setButtonAccessory(
            new ButtonBuilder()
              .setCustomId(SETTINGS_CUSTOM_IDS.SERVER_ALL_CH)
              .setLabel('Allow All')
              .setStyle(ButtonStyle.Secondary)
              .setDisabled(guild.allowedChannels.length === 0),
          ),
      )
      .addActionRowComponents(
        new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
          new ChannelSelectMenuBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.SERVER_ALLOWED_CH)
            .setPlaceholder('Restrict Yunimi to specific channels')
            .setMinValues(0)
            .setMaxValues(10)
            .addChannelTypes(ChannelType.GuildText, ChannelType.PublicThread),
        ),
      )
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          `**Continuous Reply Channels**\nCurrent: ${contText}`,
        ),
      )
      .addActionRowComponents(
        new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
          new ChannelSelectMenuBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.SERVER_CONT_CH)
            .setPlaceholder('Select continuous-reply channels')
            .setMinValues(0)
            .setMaxValues(10)
            .addChannelTypes(ChannelType.GuildText, ChannelType.PublicThread),
        ),
      );
  } else {
    const resetText = formatUtcResetCountdown();
    const guildUsed = quota.guildUsed ?? 0;
    const guildLimit = quota.guildLimit ?? guild.dailyQuotaLimit ?? 1000;
    const serverWideOn = Boolean(guild.serverChatHistory);

    container
      .addSectionComponents(
        new SectionBuilder()
          .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
              '**Shared Server Memory**\nOpt-in shared server facts, member roles, and public social context (DM secrets stay private).',
            ),
          )
          .setButtonAccessory(
            toggleAccessory(SETTINGS_CUSTOM_IDS.SERVER_MEM_TOGGLE, guild.serverMemoryEnabled),
          ),
      )
      .addSectionComponents(
        new SectionBuilder()
          .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
              '**Server-Wide Shared History**\nShare one bounded conversation window & episodic recap across all channels in this server.',
            ),
          )
          .setButtonAccessory(
            toggleAccessory(SETTINGS_CUSTOM_IDS.SERVER_HISTORY_TOGGLE, serverWideOn),
          ),
      )
      .addSectionComponents(
        new SectionBuilder()
          .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
              '**Inspect Server Memory**\nView the current Server Card and shared server facts.',
            ),
          )
          .setButtonAccessory(
            new ButtonBuilder()
              .setCustomId(SETTINGS_CUSTOM_IDS.SERVER_MEM_VIEW)
              .setLabel('View')
              .setStyle(ButtonStyle.Secondary),
          ),
      )
      .addSeparatorComponents(divider())
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          `**Server Daily Quota**\n${guildUsed.toLocaleString('en-US')} / ${guildLimit.toLocaleString('en-US')} messages today • Resets at 00:00 UTC (in ${resetText})`,
        ),
      )
      .addSectionComponents(
        new SectionBuilder()
          .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
              `**Download ${serverWideOn ? 'Server' : 'Channel'} History**\nExport the recent conversation window as a \`.txt\` file.`,
            ),
          )
          .setButtonAccessory(
            new ButtonBuilder()
              .setCustomId(SETTINGS_CUSTOM_IDS.SERVER_DOWNLOAD_HIST)
              .setLabel('Download')
              .setStyle(ButtonStyle.Secondary),
          ),
      )
      .addSectionComponents(
        new SectionBuilder()
          .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
              `**Clear ${serverWideOn ? 'Server' : 'Channel'} Context**\nClears recent conversation history ${serverWideOn ? 'across this server' : 'in this channel'}.`,
            ),
          )
          .setButtonAccessory(
            new ButtonBuilder()
              .setCustomId(
                opts.confirmClear
                  ? SETTINGS_CUSTOM_IDS.SERVER_CLEAR_CONFIRM
                  : SETTINGS_CUSTOM_IDS.SERVER_CLEAR_ASK,
              )
              .setLabel(opts.confirmClear ? 'Confirm Clear' : 'Clear Context')
              .setStyle(ButtonStyle.Danger),
          ),
      )
      .addSectionComponents(
        new SectionBuilder()
          .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
              '**Clear Server Memory**\nDeletes all shared server facts, member profiles, and social edges.',
            ),
          )
          .setButtonAccessory(
            new ButtonBuilder()
              .setCustomId(
                opts.confirmServerMemClear
                  ? SETTINGS_CUSTOM_IDS.SERVER_MEM_CLEAR_CONFIRM
                  : SETTINGS_CUSTOM_IDS.SERVER_MEM_CLEAR_ASK,
              )
              .setLabel(opts.confirmServerMemClear ? 'Confirm Wipe' : 'Clear Memory')
              .setStyle(ButtonStyle.Danger),
          ),
      );
  }

  if (opts.statusNote) {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(`-# ${opts.statusNote}`));
  }

  container.addSeparatorComponents(divider()).addActionRowComponents(buildNavRow('server', page));
  return container;
}

export async function replyWithMainSettingsHub(
  interaction: ChatInputCommandInteraction,
  _deps: SettingsUiDeps,
): Promise<void> {
  const canManage = Boolean(interaction.guildId && assertManageGuild(interaction));
  await interaction.reply({
    flags: v2EphemeralFlags(),
    components: [renderMainSettingsHub(canManage)],
  });
  panelAutoDeleter.touch(`${interaction.user.id}:${interaction.channelId}`, () =>
    interaction.deleteReply(),
  );
}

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
  const panelKey = `${userId}:${channelId}`;

  // Refresh bounded auto-delete TTL on every interaction with the panel
  panelAutoDeleter.touch(panelKey, () => interaction.deleteReply());

  if (id === SETTINGS_CUSTOM_IDS.NAV_MAIN) {
    await interaction.update({ components: [renderMainSettingsHub(canManage)] });
    return;
  }

  // User navigation
  if (id === SETTINGS_CUSTOM_IDS.NAV_USER_FIRST || id === SETTINGS_CUSTOM_IDS.NAV_USER_P1) {
    await interaction.update({ components: [await renderUserSettingsPage(1, userId, guildId, deps)] });
    return;
  }
  if (id === SETTINGS_CUSTOM_IDS.NAV_USER_P2) {
    await interaction.update({ components: [await renderUserSettingsPage(2, userId, guildId, deps)] });
    return;
  }
  if (id === SETTINGS_CUSTOM_IDS.NAV_USER_P3 || id === SETTINGS_CUSTOM_IDS.NAV_USER_LAST) {
    await interaction.update({ components: [await renderUserSettingsPage(3, userId, guildId, deps)] });
    return;
  }

  // User actions
  if (id === SETTINGS_CUSTOM_IDS.USER_TZ_OPEN) {
    const current = await deps.settingsService.getUserSettings(userId);
    const modal = new ModalBuilder()
      .setCustomId(SETTINGS_CUSTOM_IDS.USER_TZ_MODAL)
      .setTitle('Set Your Timezone')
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
    const modal = new ModalBuilder()
      .setCustomId(SETTINGS_CUSTOM_IDS.USER_PERS_MODAL)
      .setTitle('Custom Personality (Personal)')
      .addComponents(
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.USER_PERS_INPUT)
            .setLabel('Tone / style instructions (max 500 chars)')
            .setStyle(TextInputStyle.Paragraph)
            .setValue(current.customPersonality ?? '')
            .setPlaceholder('e.g. Reply concisely with dry humor and code examples.')
            .setRequired(false)
            .setMaxLength(MAX_PERSONALITY_CHARS),
        ),
      );
    await interaction.showModal(modal);
    return;
  }

  if (id === SETTINGS_CUSTOM_IDS.USER_PERS_CLEAR) {
    await deps.settingsService.updateUserSettings(userId, { customPersonality: null });
    await interaction.update({
      components: [
        await renderUserSettingsPage(1, userId, guildId, deps, {
          statusNote: 'Personal custom personality reset to default.',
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
    await interaction.update({ components: [await renderUserSettingsPage(2, userId, guildId, deps)] });
    return;
  }

  if (id === SETTINGS_CUSTOM_IDS.USER_MEM_TOGGLE) {
    const current = await deps.settingsService.getUserSettings(userId);
    await deps.settingsService.updateUserSettings(userId, { memoryEnabled: !current.memoryEnabled });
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
          await renderUserSettingsPage(3, userId, guildId, deps, {
            statusNote: 'Please wait a few seconds before downloading history again.',
          }),
        ],
      });
      return;
    }
    downloadCooldowns.set(userId, Date.now());
    const messages = await deps.conversationRepo.getRecent(
      `dm:${userId}`,
      LIMITS.CONTEXT.MAX_RECENT_MESSAGES,
    );
    if (messages.length === 0) {
      await interaction.update({
        components: [
          await renderUserSettingsPage(3, userId, guildId, deps, {
            statusNote: 'No recent DM conversation history to export.',
          }),
        ],
      });
      return;
    }
    const buf = formatHistoryExport(`DM (${interaction.user.username})`, messages);
    await interaction.reply({
      content: `Exported ${messages.length} recent DM message(s).`,
      files: [new AttachmentBuilder(buf, { name: 'yunimi-dm-history.txt' })],
      ephemeral: true,
    });
    return;
  }

  if (id === SETTINGS_CUSTOM_IDS.USER_CLEAR_ASK) {
    await interaction.update({
      components: [await renderUserSettingsPage(3, userId, guildId, deps, { confirmClear: true })],
    });
    return;
  }

  if (id === SETTINGS_CUSTOM_IDS.USER_CLEAR_CONFIRM) {
    await deps.conversationRepo.clear(`dm:${userId}`);
    await interaction.update({
      components: [
        await renderUserSettingsPage(3, userId, guildId, deps, {
          statusNote: 'DM conversation context cleared.',
        }),
      ],
    });
    return;
  }

  if (id === SETTINGS_CUSTOM_IDS.USER_MEM_WIPE_ASK) {
    await interaction.update({
      components: [await renderUserSettingsPage(3, userId, guildId, deps, { confirmMemWipe: true })],
    });
    return;
  }

  if (id === SETTINGS_CUSTOM_IDS.USER_MEM_WIPE_CONFIRM) {
    if (deps.memoryService) {
      await deps.memoryService.deleteAllUserMemory(userId);
    }
    await interaction.update({
      components: [
        await renderUserSettingsPage(3, userId, guildId, deps, {
          statusNote: 'All personal memories permanently deleted.',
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

  if (id === SETTINGS_CUSTOM_IDS.NAV_SERVER_FIRST || id === SETTINGS_CUSTOM_IDS.NAV_SERVER_P1) {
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
  if (id === SETTINGS_CUSTOM_IDS.NAV_SERVER_P3 || id === SETTINGS_CUSTOM_IDS.NAV_SERVER_LAST) {
    await interaction.update({
      components: [await renderServerSettingsPage(3, guildId, channelId, userId, deps)],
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

  if (id === SETTINGS_CUSTOM_IDS.SERVER_PERS_OPEN) {
    const current = await deps.settingsService.getGuildSettings(guildId);
    const modal = new ModalBuilder()
      .setCustomId(SETTINGS_CUSTOM_IDS.SERVER_PERS_MODAL)
      .setTitle('Custom Personality (Server)')
      .addComponents(
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.SERVER_PERS_INPUT)
            .setLabel('Server tone / style instructions (max 500 chars)')
            .setStyle(TextInputStyle.Paragraph)
            .setValue(current.customPersonality ?? '')
            .setPlaceholder('e.g. Keep replies upbeat and gaming-themed for our server.')
            .setRequired(false)
            .setMaxLength(MAX_PERSONALITY_CHARS),
        ),
      );
    await interaction.showModal(modal);
    return;
  }

  if (id === SETTINGS_CUSTOM_IDS.SERVER_PERS_CLEAR) {
    await deps.settingsService.updateGuildSettings(guildId, { customPersonality: null });
    await interaction.update({
      components: [
        await renderServerSettingsPage(1, guildId, channelId, userId, deps, {
          statusNote: 'Server custom personality reset to default.',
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
            ? 'Disabled continuous reply in this channel.'
            : 'Enabled continuous reply in this channel — everyone here can chat without pinging.',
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
          statusNote: 'Reset allowed channels to all text channels.',
        }),
      ],
    });
    return;
  }

  if (id === SETTINGS_CUSTOM_IDS.SERVER_MEM_TOGGLE) {
    const current = await deps.settingsService.getGuildSettings(guildId);
    await deps.settingsService.updateGuildSettings(guildId, {
      serverMemoryEnabled: !current.serverMemoryEnabled,
    });
    await interaction.update({
      components: [await renderServerSettingsPage(3, guildId, channelId, userId, deps)],
    });
    return;
  }

  if (id === SETTINGS_CUSTOM_IDS.SERVER_HISTORY_TOGGLE) {
    const current = await deps.settingsService.getGuildSettings(guildId);
    const nextVal = !current.serverChatHistory;
    await deps.settingsService.updateGuildSettings(guildId, {
      serverChatHistory: nextVal,
    });
    await interaction.update({
      components: [
        await renderServerSettingsPage(3, guildId, channelId, userId, deps, {
          statusNote: nextVal
            ? 'Server-wide shared history enabled across channels.'
            : 'Switched back to isolated per-channel conversation history.',
        }),
      ],
    });
    return;
  }

  if (id === SETTINGS_CUSTOM_IDS.SERVER_MEM_VIEW) {
    if (!deps.guildMemoryService) {
      await interaction.update({
        components: [
          await renderServerSettingsPage(3, guildId, channelId, userId, deps, {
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
          await renderServerSettingsPage(3, guildId, channelId, userId, deps, {
            statusNote: 'Please wait a few seconds before downloading history again.',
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
          await renderServerSettingsPage(3, guildId, channelId, userId, deps, {
            statusNote: 'No recent conversation history to export.',
          }),
        ],
      });
      return;
    }
    const label = guild.serverChatHistory ? `Server (${interaction.guild?.name ?? guildId})` : `Channel #${channelId}`;
    const buf = formatHistoryExport(label, messages);
    const filename = guild.serverChatHistory ? 'yunimi-server-history.txt' : 'yunimi-channel-history.txt';
    await interaction.reply({
      content: `Exported ${messages.length} recent message(s).`,
      files: [new AttachmentBuilder(buf, { name: filename })],
      ephemeral: true,
    });
    return;
  }

  if (id === SETTINGS_CUSTOM_IDS.SERVER_CLEAR_ASK) {
    await interaction.update({
      components: [
        await renderServerSettingsPage(3, guildId, channelId, userId, deps, { confirmClear: true }),
      ],
    });
    return;
  }

  if (id === SETTINGS_CUSTOM_IDS.SERVER_CLEAR_CONFIRM) {
    const guild = await deps.settingsService.getGuildSettings(guildId);
    const convKey = buildConversationKey(guildId, channelId, userId, Boolean(guild.serverChatHistory));
    await deps.conversationRepo.clear(convKey);
    await interaction.update({
      components: [
        await renderServerSettingsPage(3, guildId, channelId, userId, deps, {
          statusNote: guild.serverChatHistory
            ? 'Server-wide conversation context cleared.'
            : 'Channel conversation context cleared.',
        }),
      ],
    });
    return;
  }

  if (id === SETTINGS_CUSTOM_IDS.SERVER_MEM_CLEAR_ASK) {
    await interaction.update({
      components: [
        await renderServerSettingsPage(3, guildId, channelId, userId, deps, {
          confirmServerMemClear: true,
        }),
      ],
    });
    return;
  }

  if (id === SETTINGS_CUSTOM_IDS.SERVER_MEM_CLEAR_CONFIRM) {
    if (deps.guildMemoryService) {
      await deps.guildMemoryService.clearGuildMemory(guildId);
    }
    await interaction.update({
      components: [
        await renderServerSettingsPage(3, guildId, channelId, userId, deps, {
          statusNote: 'All shared server memory cleared.',
        }),
      ],
    });
  }
}

export async function handleSettingsChannelSelect(
  interaction: ChannelSelectMenuInteraction,
  deps: SettingsUiDeps,
): Promise<void> {
  const id = interaction.customId;
  if (id !== SETTINGS_CUSTOM_IDS.SERVER_ALLOWED_CH && id !== SETTINGS_CUSTOM_IDS.SERVER_CONT_CH) {
    return;
  }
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

  const selected = [...interaction.values];
  if (id === SETTINGS_CUSTOM_IDS.SERVER_ALLOWED_CH) {
    await deps.settingsService.updateGuildSettings(interaction.guildId, {
      allowedChannels: selected,
    });
  } else {
    await deps.settingsService.updateGuildSettings(interaction.guildId, {
      continuousChannels: selected,
    });
  }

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
          statusNote: raw
            ? 'Personal custom personality updated.'
            : 'Personal custom personality cleared.',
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
          buildErrorCard('You need the **Manage Server** permission to edit server personality.'),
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
            statusNote: raw
              ? 'Server custom personality updated.'
              : 'Server custom personality cleared.',
          },
        ),
      ],
    });
    panelAutoDeleter.touch(`${interaction.user.id}:${interaction.channelId}`, () =>
      interaction.deleteReply(),
    );
  }
}
