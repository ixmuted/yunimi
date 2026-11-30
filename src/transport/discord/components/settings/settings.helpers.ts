import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  SeparatorBuilder,
  SeparatorSpacingSize,
  type MessageActionRowComponentBuilder,
} from 'discord.js';
import type { GuildMemoryService } from '../../../../core/memory/guild-memory.service.js';
import type { MemoryService } from '../../../../core/memory/memory.service.js';
import type {
  ConversationMessage,
  IConversationRepository,
} from '../../../../core/ports/storage.port.js';
import type { DailyQuotaService } from '../../../../core/quota/daily-quota.service.js';
import type { EffectiveSettingsService } from '../../../../core/settings/effective-settings.service.js';
import { LruCache } from '../../../../shared/lru-cache.js';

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
  USER_FAST_TOGGLE: 'yunimi:u:fast_toggle',
  USER_CROSS_TOGGLE: 'yunimi:u:cross_toggle',
  USER_MEM_TOGGLE: 'yunimi:u:mem_toggle',
  USER_MEM_VIEW: 'yunimi:u:mem_view',
  USER_DOWNLOAD_HIST: 'yunimi:u:dl_hist',
  USER_CLEAR_ASK: 'yunimi:u:clear_ask',
  USER_CLEAR_CONFIRM: 'yunimi:u:clear_confirm',

  // Server actions
  SERVER_OVERRIDE_TOGGLE: 'yunimi:s:override_toggle',
  SERVER_FAST_TOGGLE: 'yunimi:s:fast_toggle',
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

export const TOTAL_PAGES = 2;
export const PANEL_AUTO_DELETE_MS = 5 * 60_000;
export const MAX_TRACKED_PANELS = 250;
export const MAX_PERSONALITY_CHARS = 500;
export const MAX_EXPORT_BYTES = 48 * 1024;
export const EXPORT_COOLDOWN_MS = 15_000;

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

export const panelAutoDeleter = new SettingsPanelAutoDeleter();
export const downloadCooldowns = new LruCache<string, number>(1_000, EXPORT_COOLDOWN_MS);

export function sweepSettingsUiCaches(): number {
  return downloadCooldowns.sweepExpired();
}

export function clearSettingsUiTimers(): void {
  panelAutoDeleter.clearAll();
  downloadCooldowns.clear();
}

export function formatHistoryExport(title: string, messages: readonly ConversationMessage[]): Buffer {
  const header = `Yunimi History — ${title}\nExported: ${new Date().toISOString()}\nMessages: ${messages.length}\n${'='.repeat(50)}\n\n`;
  const lines = messages.map((m) => {
    const ts = m.timestamp instanceof Date ? m.timestamp.toISOString() : String(m.timestamp);
    const who = m.role === 'model' ? 'Yunimi' : (m.authorName ?? m.authorId ?? 'User');
    return `[${ts}] ${who}:\n${m.content}\n`;
  });
  const buf = Buffer.from(`${header}${lines.join('\n')}`, 'utf8');
  return buf.byteLength > MAX_EXPORT_BYTES ? buf.subarray(0, MAX_EXPORT_BYTES) : buf;
}

export function toggleBtn(customId: string, enabled: boolean): ButtonBuilder {
  return new ButtonBuilder()
    .setCustomId(customId)
    .setLabel(enabled ? 'On' : 'Off')
    .setStyle(enabled ? ButtonStyle.Success : ButtonStyle.Secondary);
}

export function divider(): SeparatorBuilder {
  return new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true);
}

export function buildNavRow(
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
