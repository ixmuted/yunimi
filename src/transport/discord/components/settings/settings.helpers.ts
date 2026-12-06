import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  SeparatorBuilder,
  SeparatorSpacingSize,
  type MessageActionRowComponentBuilder,
} from 'discord.js';
import { LIMITS } from '../../../../config/limits.config.js';
import type { GuildMemoryService } from '../../../../core/memory/guild-memory.service.js';
import type { MemoryService } from '../../../../core/memory/memory.service.js';
import type {
  ArchivedConversationMessage,
  ConversationMessage,
  IConversationRepository,
} from '../../../../core/ports/storage.port.js';

const gzipAsync = promisify(gzip);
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
  USER_KEY_OPEN: 'yunimi:u:key_open',
  USER_KEY_MODAL: 'yunimi:u:key_modal',
  USER_KEY_GROQ_INPUT: 'yunimi:u:key_groq_input',
  USER_KEY_GEMINI_INPUT: 'yunimi:u:key_gemini_input',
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
  ownerUserIds?: ReadonlySet<string>;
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

export interface HistoryExportFile {
  name: string;
  buffer: Buffer;
}

export interface StreamingHistoryExportResult {
  files: HistoryExportFile[];
  messageCount: number;
  rawBytes: number;
  compressed: boolean;
  truncated: boolean;
}

export interface StreamingHistoryExportOptions {
  title: string;
  baseFileName: string;
  resolveChannelLabel?: (msg: ArchivedConversationMessage) => string | undefined;
  maxPartBytes?: number;
  maxRawBytes?: number;
  maxParts?: number;
}

function formatMessageEntry(
  m: ConversationMessage & { conversationKey?: string; channelId?: string },
  channelLabel?: string,
): string {
  const ts = m.timestamp instanceof Date ? m.timestamp.toISOString() : String(m.timestamp);
  const who = m.role === 'model' ? 'Yunimi' : (m.authorName ?? m.authorId ?? 'User');
  const scopeTag = channelLabel ? ` [${channelLabel}]` : '';
  return `[${ts}]${scopeTag} ${who}:\n${m.content}\n\n`;
}

/**
 * Streams an entire conversation archive into Discord-safe attachment buffer(s):
 * - Keeps memory bounded (capped by `maxRawBytes`, default 32 MB raw text).
 * - Sends plain `.txt` when <= `maxPartBytes` (7.5 MB).
 * - Automatically gzip-compresses (`.txt.gz`, ~5-8x smaller) and splits into parts when larger,
 *   so long chats never crash Node RSS limits or hit Discord's upload limit.
 */
export async function buildStreamingHistoryExport(
  stream: AsyncIterable<ArchivedConversationMessage>,
  options: StreamingHistoryExportOptions,
): Promise<StreamingHistoryExportResult> {
  const maxPartBytes = options.maxPartBytes ?? LIMITS.CONTEXT.MAX_DISCORD_PART_BYTES;
  const maxRawBytes = options.maxRawBytes ?? LIMITS.CONTEXT.MAX_EXPORT_RAW_BYTES;
  const maxParts = options.maxParts ?? LIMITS.CONTEXT.MAX_EXPORT_PARTS;
  const exportedAt = new Date().toISOString();
  const header = `Yunimi Full Chat History — ${options.title}\nExported: ${exportedAt}\n${'='.repeat(60)}\n\n`;
  const headerBuf = Buffer.from(header, 'utf8');

  const rawChunks: Buffer[] = [headerBuf];
  let rawBytes = headerBuf.byteLength;
  let messageCount = 0;
  let truncated = false;

  for await (const msg of stream) {
    const label = options.resolveChannelLabel?.(msg);
    const entryBuf = Buffer.from(formatMessageEntry(msg, label), 'utf8');
    if (rawBytes + entryBuf.byteLength > maxRawBytes) {
      truncated = true;
      break;
    }
    rawChunks.push(entryBuf);
    rawBytes += entryBuf.byteLength;
    messageCount += 1;
  }

  if (messageCount === 0) {
    return { files: [], messageCount: 0, rawBytes: 0, compressed: false, truncated: false };
  }

  if (truncated) {
    const notice = Buffer.from(
      `\n[Export safety cap reached at ${Math.round(maxRawBytes / (1024 * 1024))} MB — remaining messages omitted to protect server stability.]\n`,
      'utf8',
    );
    rawChunks.push(notice);
    rawBytes += notice.byteLength;
  }

  // Fast path: fits directly in a single human-readable .txt attachment
  if (rawBytes <= maxPartBytes) {
    return {
      files: [{ name: `${options.baseFileName}.txt`, buffer: Buffer.concat(rawChunks, rawBytes) }],
      messageCount,
      rawBytes,
      compressed: false,
      truncated,
    };
  }

  // Large export path: try single gzipped .txt.gz first (text compresses ~5-8x)
  const fullBuf = Buffer.concat(rawChunks, rawBytes);
  const gzAll = await gzipAsync(fullBuf, { level: 6 });
  if (gzAll.byteLength <= maxPartBytes) {
    return {
      files: [{ name: `${options.baseFileName}.txt.gz`, buffer: gzAll }],
      messageCount,
      rawBytes,
      compressed: true,
      truncated,
    };
  }

  // Huge export path: split raw buffer cleanly on newline boundaries into multiple .txt.gz parts
  const files: HistoryExportFile[] = [];
  const targetRawChunk = Math.max(Math.floor(fullBuf.byteLength / maxParts), 1024 * 1024);
  let cursor = 0;
  let partNum = 1;

  while (cursor < fullBuf.byteLength && partNum <= maxParts) {
    let end =
      partNum === maxParts ? fullBuf.byteLength : Math.min(cursor + targetRawChunk, fullBuf.byteLength);
    if (end < fullBuf.byteLength) {
      const nl = fullBuf.indexOf(0x0a, end);
      if (nl !== -1 && nl - end < 8192) end = nl + 1;
    }

    let slice = fullBuf.subarray(cursor, end);
    let gzPart = await gzipAsync(slice, { level: 6 });

    // If a single compressed part still exceeds Discord's limit, trim it safely
    while (gzPart.byteLength > maxPartBytes && slice.byteLength > 64 * 1024) {
      end = cursor + Math.floor(slice.byteLength * 0.75);
      slice = fullBuf.subarray(cursor, end);
      gzPart = await gzipAsync(slice, { level: 6 });
    }

    files.push({
      name: `${options.baseFileName}-part${partNum}.txt.gz`,
      buffer: gzPart,
    });
    cursor = end;
    partNum += 1;
  }

  if (cursor < fullBuf.byteLength) {
    truncated = true;
  }

  return { files, messageCount, rawBytes, compressed: true, truncated };
}

export function formatHistoryExport(title: string, messages: readonly ConversationMessage[]): Buffer {
  const header = `Yunimi History — ${title}\nExported: ${new Date().toISOString()}\nMessages: ${messages.length}\n${'='.repeat(50)}\n\n`;
  const lines = messages.map((m) => formatMessageEntry(m));
  const buf = Buffer.from(`${header}${lines.join('')}`, 'utf8');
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
