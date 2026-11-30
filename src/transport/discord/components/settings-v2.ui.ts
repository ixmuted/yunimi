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
  // Navigation (2 equal-sized pages per tier)
  NAV_MAIN: 'yunimi:nav:main',
  NAV_USER_P1: 'yunimi:nav:u_p1',
  NAV_USER_P2: 'yunimi:nav:u_p2',
  NAV_SERVER_P1: 'yunimi:nav:s_p1',
  NAV_SERVER_P2: 'yunimi:nav:s_p2',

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
  USER_CROSS_TOGGLE: 'yunimi:u:cross_toggle',
  USER_MEM_TOGGLE: 'yunimi:u:mem_toggle',
  USER_MEM_VIEW: 'yunimi:u:mem_view',
  USER_DOWNLOAD_HIST: 'yunimi:u:dl_hist',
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
  SERVER_DOWNLOAD_HIST: 'yunimi:s:dl_hist',
  SERVER_FMT_TEXT: 'yunimi:s:fmt_text',
  SERVER_FMT_V2: 'yunimi:s:fmt_v2',
  SERVER_ALLOWED_CH: 'yunimi:s:allowed_ch',
  SERVER_ALL_CH: 'yunimi:s:all_ch',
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
  ownerGuildIds?: ReadonlySet<string>;
}

const TOTAL_PAGES = 2;
const PANEL_AUTO_DELETE_MS = 5 * 60_000;
const MAX_TRACKED_PANELS = 250;
const MAX_PERSONALITY_CHARS = 500;
const MAX_EXPORT_BYTES = 48 * 1024;
const EXPORT_COOLDOWN_MS = 15_000;

class SettingsPanelAutoDeleter {
  private readonly timers = new Map<string, NodeJS.Timeout>();

  touch(panelKey: string, deleteFn: () => Promise<unknown>): void {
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

  clearAll(): void {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
  }
}

const panelAutoDeleter = new SettingsPanelAutoDeleter();
const downloadCooldowns = new LruCache<string, number>(1_000, EXPORT_COOLDOWN_MS);

export function sweepSettingsUiCaches(): number {
  return downloadCooldowns.sweepExpired();
}

export function clearSettingsUiTimers(): void {
  panelAutoDeleter.clearAll();
  downloadCooldowns.clear();
}

function formatHistoryExport(title: string, messages: readonly ConversationMessage[]): Buffer {
  const header = `Yunimi History — ${title}\nExported: ${new Date().toISOString()}\nMessages: ${messages.length}\n${'='.repeat(50)}\n\n`;
  const lines = messages.map((m) => {
    const ts = m.timestamp instanceof Date ? m.timestamp.toISOString() : String(m.timestamp);
    const who = m.role === 'model' ? 'Yunimi' : (m.authorName ?? m.authorId ?? 'User');
    return `[${ts}] ${who}:\n${m.content}\n`;
  });
  const buf = Buffer.from(`${header}${lines.join('\n')}`, 'utf8');
  return buf.byteLength > MAX_EXPORT_BYTES ? buf.subarray(0, MAX_EXPORT_BYTES) : buf;
}

function toggleBtn(customId: string, enabled: boolean): ButtonBuilder {
  return new ButtonBuilder()
    .setCustomId(customId)
    .setLabel(enabled ? 'On' : 'Off')
    .setStyle(enabled ? ButtonStyle.Success : ButtonStyle.Secondary);
}

function divider(): SeparatorBuilder {
  return new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true);
}

function buildNavRow(
  scope: 'user' | 'server',
  page: 1 | 2,
): ActionRowBuilder<MessageActionRowComponentBuilder> {
  const p1 = scope === 'user' ? SETTINGS_CUSTOM_IDS.NAV_USER_P1 : SETTINGS_CUSTOM_IDS.NAV_SERVER_P1;
  const p2 = scope === 'user' ? SETTINGS_CUSTOM_IDS.NAV_USER_P2 : SETTINGS_CUSTOM_IDS.NAV_SERVER_P2;

  return new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(SETTINGS_CUSTOM_IDS.NAV_MAIN)
      .setLabel('⌂ Home')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(page === 1 ? `${scope}:noop_prev` : p1)
      .setLabel('‹')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page === 1),
    new ButtonBuilder()
      .setCustomId(`${scope}:page_indicator`)
      .setLabel(`${page} / ${TOTAL_PAGES}`)
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(true),
    new ButtonBuilder()
      .setCustomId(page === 2 ? `${scope}:noop_next` : p2)
      .setLabel('›')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page === 2),
  );
}

export function renderMainSettingsHub(canManageGuild: boolean): ContainerBuilder {
  const container = new ContainerBuilder()
    .setAccentColor(YUNIMI_ACCENT_COLOR)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        '### Yunimi Settings\nPick a panel below. All changes save automatically.',
      ),
    )
    .addSeparatorComponents(divider())
    .addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(
          new TextDisplayBuilder().setContent(
            '**User Settings**\nReply style, continuous reply, persona, and unified memory.',
          ),
        )
        .setButtonAccessory(
          new ButtonBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.NAV_USER_P1)
            .setLabel('Open ›')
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
              '**Server Settings**\nServer style, override, channels, and unified server memory.',
            ),
          )
          .setButtonAccessory(
            new ButtonBuilder()
              .setCustomId(SETTINGS_CUSTOM_IDS.NAV_SERVER_P1)
              .setLabel('Open ›')
              .setStyle(ButtonStyle.Secondary),
          ),
      );
  }

  container
    .addSeparatorComponents(divider())
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent('-# Auto-closes after 5 min of inactivity.'),
    );

  return container;
}

export async function renderUserSettingsPage(
  page: 1 | 2,
  userId: string,
  guildId: string | null,
  deps: SettingsUiDeps,
  opts: { confirmClear?: boolean; statusNote?: string } = {},
): Promise<ContainerBuilder> {
  const [user, guild, quota] = await Promise.all([
    deps.settingsService.getUserSettings(userId),
    guildId ? deps.settingsService.getGuildSettings(guildId) : Promise.resolve(null),
    deps.quotaService.getStatus(userId, null),
  ]);

  const crossOn = Boolean(user.crossContextEnabled);
  const lockedByServer = Boolean(guild?.serverOverride && !crossOn);

  const container = new ContainerBuilder()
    .setAccentColor(YUNIMI_ACCENT_COLOR)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `### User Settings  •  ${page === 1 ? 'Style & Behavior' : 'Memory & Data'}`,
      ),
    )
    .addSeparatorComponents(divider());

  if (page === 1) {
    const persLabel = user.customPersonality
      ? truncateText(user.customPersonality, 60)
      : 'Default';

    container
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          `**Reply Style**${lockedByServer ? ' *(server override active)*' : ''}\nStandard sends clean chat text; Card wraps replies in a green box.`,
        ),
      )
      .addActionRowComponents(
        new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.USER_FMT_TEXT)
            .setLabel('Standard')
            .setStyle(user.responseFormat === 'text' ? ButtonStyle.Primary : ButtonStyle.Secondary),
          new ButtonBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.USER_FMT_V2)
            .setLabel('Card')
            .setStyle(
              user.responseFormat === 'v2_card' ? ButtonStyle.Primary : ButtonStyle.Secondary,
            ),
        ),
      )
      .addSeparatorComponents(divider())
      .addSectionComponents(
        new SectionBuilder()
          .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
              '**Continuous Reply**\nChat without pinging `@Yunimi` in allowed channels.',
            ),
          )
          .setButtonAccessory(toggleBtn(SETTINGS_CUSTOM_IDS.USER_CONT_TOGGLE, user.continuousReply)),
      )
      .addSeparatorComponents(divider())
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          `**Timezone & Persona**\nTZ: \`${user.timezone}\`  •  Persona: \`${persLabel}\``,
        ),
      )
      .addActionRowComponents(
        new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.USER_TZ_OPEN)
            .setLabel('Timezone')
            .setStyle(ButtonStyle.Secondary),
          new ButtonBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.USER_PERS_OPEN)
            .setLabel('Persona')
            .setStyle(ButtonStyle.Secondary),
          new ButtonBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.USER_PERS_CLEAR)
            .setLabel('Reset Persona')
            .setStyle(ButtonStyle.Danger)
            .setDisabled(!user.customPersonality),
        ),
      );
  } else {
    const resetText = formatUtcResetCountdown();
    const unifiedMemOn = Boolean(user.memoryEnabled || user.crossContextEnabled);
    const memCtx: MemoryContext = guildId
      ? { kind: 'guild', userId, guildId }
      : { kind: 'dm', userId };
    const histKey = unifiedMemOn ? `user:${userId}` : `dm:${userId}`;

    const [recentHist, profile, facts] = await Promise.all([
      deps.conversationRepo.getRecent(histKey, 1).catch(() => []),
      deps.memoryService ? deps.memoryService.getOrLoadProfile(userId).catch(() => null) : Promise.resolve(null),
      deps.memoryService ? deps.memoryService.listVisibleFacts(memCtx).catch(() => []) : Promise.resolve([]),
    ]);
    const hasHistory = recentHist.length > 0;
    const hasMemory = Boolean(profile?.card || facts.length > 0);
    const hasAnyData = hasHistory || hasMemory;

    container
      .addSectionComponents(
        new SectionBuilder()
          .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
              '**Memory**\nRemember your profile, facts & chat history across servers and DMs (keeps your personal style).',
            ),
          )
          .setButtonAccessory(toggleBtn(SETTINGS_CUSTOM_IDS.USER_MEM_TOGGLE, unifiedMemOn)),
      )
      .addSeparatorComponents(divider())
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          `**Daily Quota**\nToday: **${quota.userUsed.toLocaleString('en-US')} / ${quota.userLimit.toLocaleString('en-US')}** msgs • Resets in ${resetText}`,
        ),
      )
      .addSeparatorComponents(divider())
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          `**Your Data**\nSaved facts: **${facts.length}**  •  History: **${hasHistory ? 'Available' : 'Empty'}**`,
        ),
      )
      .addActionRowComponents(
        new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.USER_MEM_VIEW)
            .setLabel('View Memory')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(!hasMemory),
          new ButtonBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.USER_DOWNLOAD_HIST)
            .setLabel('Download')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(!hasHistory),
          new ButtonBuilder()
            .setCustomId(
              opts.confirmClear
                ? SETTINGS_CUSTOM_IDS.USER_CLEAR_CONFIRM
                : SETTINGS_CUSTOM_IDS.USER_CLEAR_ASK,
            )
            .setLabel(opts.confirmClear ? 'Confirm Clear All' : 'Clear Data')
            .setStyle(ButtonStyle.Danger)
            .setDisabled(!hasAnyData),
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
  page: 1 | 2,
  guildId: string,
  channelId: string,
  userId: string,
  deps: SettingsUiDeps,
  opts: { confirmClear?: boolean; statusNote?: string } = {},
): Promise<ContainerBuilder> {
  const [guild, quota] = await Promise.all([
    deps.settingsService.getGuildSettings(guildId),
    deps.quotaService.getStatus(userId, guildId),
  ]);

  const container = new ContainerBuilder()
    .setAccentColor(YUNIMI_ACCENT_COLOR)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `### Server Settings  •  ${page === 1 ? 'Style & Persona' : 'Channels & Memory'}`,
      ),
    )
    .addSeparatorComponents(divider());

  if (page === 1) {
    const persLabel = guild.customPersonality
      ? truncateText(guild.customPersonality, 60)
      : 'Default';

    container
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          '**Reply Style**\nDefault format for this server (Standard chat text or Card box).',
        ),
      )
      .addActionRowComponents(
        new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.SERVER_FMT_TEXT)
            .setLabel('Standard')
            .setStyle(guild.responseFormat === 'text' ? ButtonStyle.Primary : ButtonStyle.Secondary),
          new ButtonBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.SERVER_FMT_V2)
            .setLabel('Card')
            .setStyle(
              guild.responseFormat === 'v2_card' ? ButtonStyle.Primary : ButtonStyle.Secondary,
            ),
        ),
      )
      .addSeparatorComponents(divider())
      .addSectionComponents(
        new SectionBuilder()
          .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
              '**Server Override**\nApply this server’s style & persona to members (unless they enable Cross-Context).',
            ),
          )
          .setButtonAccessory(
            toggleBtn(SETTINGS_CUSTOM_IDS.SERVER_OVERRIDE_TOGGLE, guild.serverOverride),
          ),
      )
      .addSeparatorComponents(divider())
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(`**Server Persona**\nCurrent: \`${persLabel}\``),
      )
      .addActionRowComponents(
        new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.SERVER_PERS_OPEN)
            .setLabel(guild.customPersonality ? 'Edit Persona' : 'Set Persona')
            .setStyle(ButtonStyle.Secondary),
          new ButtonBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.SERVER_PERS_CLEAR)
            .setLabel('Reset Persona')
            .setStyle(ButtonStyle.Danger)
            .setDisabled(!guild.customPersonality),
        ),
      );
  } else {
    const resetText = formatUtcResetCountdown();
    const guildUsed = quota.guildUsed ?? 0;
    const guildLimit = quota.guildLimit ?? guild.dailyQuotaLimit ?? 1000;
    const thisChannelAuto = guild.continuousChannels.includes(channelId);
    const serverMemOn = Boolean(guild.serverMemoryEnabled || guild.serverChatHistory);
    const allowedText =
      guild.allowedChannels.length > 0
        ? guild.allowedChannels.map((id) => `<#${id}>`).join(', ')
        : 'All channels';
    const convKey = buildConversationKey(guildId, channelId, userId, Boolean(guild.serverChatHistory));
    const isOwnerServer = Boolean(deps.ownerGuildIds?.has(guildId));
    const [recentHist, guildDoc, mediaQuota] = await Promise.all([
      deps.conversationRepo.getRecent(convKey, 1).catch(() => []),
      deps.guildMemoryService ? deps.guildMemoryService.getGuildDoc(guildId).catch(() => null) : Promise.resolve(null),
      isOwnerServer ? deps.quotaService.getMediaStatus(guildId).catch(() => null) : Promise.resolve(null),
    ]);
    const hasHistory = recentHist.length > 0;
    const hasServerMem = Boolean(guildDoc?.card || (guildDoc?.facts?.length ?? 0) > 0);
    const hasAnyData = hasHistory || hasServerMem;

    container
      .addSectionComponents(
        new SectionBuilder()
          .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
              `**This Channel Auto-Reply** (<#${channelId}>)\nReply to everyone here without pings • Allowed: ${allowedText}`,
            ),
          )
          .setButtonAccessory(
            toggleBtn(SETTINGS_CUSTOM_IDS.SERVER_TOGGLE_THIS_CONT_CH, thisChannelAuto),
          ),
      )
      .addActionRowComponents(
        new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
          new ChannelSelectMenuBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.SERVER_ALLOWED_CH)
            .setPlaceholder('Allowed channels')
            .setMinValues(0)
            .setMaxValues(10)
            .addChannelTypes(ChannelType.GuildText, ChannelType.PublicThread),
        ),
      )
      .addSeparatorComponents(divider())
      .addSectionComponents(
        new SectionBuilder()
          .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
              '**Server Memory**\nUnified server-wide shared history, server facts, roles & social context (DMs stay private).',
            ),
          )
          .setButtonAccessory(toggleBtn(SETTINGS_CUSTOM_IDS.SERVER_MEM_TOGGLE, serverMemOn)),
      )
      .addSeparatorComponents(divider())
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          mediaQuota
            ? `**Data & Quota**\nToday: **${guildUsed.toLocaleString('en-US')} / ${guildLimit.toLocaleString('en-US')}** msgs • GIFs & Memes: **${mediaQuota.used.toLocaleString('en-US')} / ${mediaQuota.limit.toLocaleString('en-US')}** • Resets in ${resetText}`
            : `**Data & Quota**\nToday: **${guildUsed.toLocaleString('en-US')} / ${guildLimit.toLocaleString('en-US')}** msgs • Resets in ${resetText}`,
        ),
      )
      .addActionRowComponents(
        new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.SERVER_MEM_VIEW)
            .setLabel('View Memory')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(!hasServerMem),
          new ButtonBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.SERVER_DOWNLOAD_HIST)
            .setLabel('Download')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(!hasHistory),
          new ButtonBuilder()
            .setCustomId(SETTINGS_CUSTOM_IDS.SERVER_ALL_CH)
            .setLabel('Allow All')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(guild.allowedChannels.length === 0),
          new ButtonBuilder()
            .setCustomId(
              opts.confirmClear
                ? SETTINGS_CUSTOM_IDS.SERVER_CLEAR_CONFIRM
                : SETTINGS_CUSTOM_IDS.SERVER_CLEAR_ASK,
            )
            .setLabel(opts.confirmClear ? 'Confirm Clear' : 'Clear Data')
            .setStyle(ButtonStyle.Danger)
            .setDisabled(!hasAnyData),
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

  if (id === SETTINGS_CUSTOM_IDS.USER_MEM_TOGGLE) {
    const current = await deps.settingsService.getUserSettings(userId);
    const nextVal = !(current.memoryEnabled || current.crossContextEnabled);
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
    const nextVal = !(current.serverMemoryEnabled || current.serverChatHistory);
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
