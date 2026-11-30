import {
  MessageFlags,
  StickerFormatType,
  type Attachment,
  type Embed,
  type Message,
  type Sticker,
} from 'discord.js';
import { LIMITS } from '../../../config/limits.config.js';
import type {
  NormalizedMediaItem,
  NormalizedMediaKind,
} from '../../../core/ports/transport.port.js';
import { sleep } from '../../../shared/async.helpers.js';
import { safeFetchMessage } from '../../../shared/discord.helpers.js';
import type { GuildCapabilityDecision } from './guild-capability.gate.js';

export interface MediaCollectorResult {
  items: NormalizedMediaItem[];
  skippedCount: number;
  warnings: string[];
}

const TENOR_GIPHY_RE =
  /https?:\/\/(?:www\.)?(?:tenor\.com\/view\/|media\.tenor\.com\/|giphy\.com\/gifs\/|media\.giphy\.com\/)\S+/i;
const CUSTOM_EMOJI_RE = /<(a?):([a-zA-Z0-9_]+):(\d{17,20})>/g;

function inferAttachmentKind(mime: string, isVoiceMessage: boolean): NormalizedMediaKind {
  if (isVoiceMessage) return 'voice';
  if (mime === 'image/gif') return 'gif';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  return 'document';
}

export async function collectOwnerServerMedia(params: {
  message: Message;
  capability: GuildCapabilityDecision;
  extraAttachments?: readonly Attachment[];
  extraStickers?: readonly Sticker[];
  extraEmbeds?: readonly Embed[];
}): Promise<MediaCollectorResult> {
  // Strict Owner-Server gate: skip ALL media collection before any HTTP call on non-owner servers
  if (!params.capability.allowMedia || !params.capability.caps) {
    const skippedCount =
      params.message.attachments.size +
      params.message.stickers.size +
      (params.extraAttachments?.length ?? 0) +
      (params.extraStickers?.length ?? 0);
    return { items: [], skippedCount, warnings: [] };
  }

  const caps = params.capability.caps;
  const items: NormalizedMediaItem[] = [];
  const warnings: string[] = [];
  let skippedCount = 0;

  const isVoice = params.message.flags.has(MessageFlags.IsVoiceMessage);

  // 1. Attachments (native pass-through: photos, GIFs, videos, audio/voice, PDFs, Office)
  const attachments: Attachment[] = [
    ...params.message.attachments.values(),
    ...(params.extraAttachments ?? []),
  ];

  for (const att of attachments) {
    if (items.length >= caps.maxAttachmentsPerTurn) {
      skippedCount += 1;
      continue;
    }
    const mime = (att.contentType ?? 'application/octet-stream').split(';')[0]!.trim().toLowerCase();
    if (att.size > caps.maxStreamBytes) {
      warnings.push(`Skipped ${att.name ?? 'file'}: exceeds 50 MB limit.`);
      skippedCount += 1;
      continue;
    }

    items.push({
      kind: inferAttachmentKind(mime, isVoice),
      url: att.url,
      mimeType: isVoice ? 'audio/ogg' : mime,
      fileName: att.name ?? `attachment_${att.id}`,
      sizeBytes: att.size,
      durationSeconds: att.duration ?? undefined,
    });
  }

  // 2. Tenor/Giphy embed MP4 unfurl (wait once ~1,200ms if link present but embeds not yet unfurled)
  let embeds: Embed[] = [...params.message.embeds, ...(params.extraEmbeds ?? [])];
  if (
    embeds.length === 0 &&
    TENOR_GIPHY_RE.test(params.message.content) &&
    items.length < caps.maxAttachmentsPerTurn
  ) {
    await sleep(LIMITS.MEDIA.GIF_UNFURL_DELAY_MS);
    const refetched = await safeFetchMessage(params.message.channel, params.message.id);
    if (refetched?.embeds.length) {
      embeds = [...refetched.embeds];
    }
  }

  for (const embed of embeds) {
    if (items.length >= caps.maxAttachmentsPerTurn) break;
    const videoUrl = embed.video?.url;
    if (videoUrl && (videoUrl.includes('tenor') || videoUrl.includes('giphy') || videoUrl.endsWith('.mp4'))) {
      items.push({
        kind: 'gif',
        url: videoUrl,
        mimeType: 'video/mp4',
        fileName: 'gif_embed.mp4',
        sizeBytes: 2 * 1024 * 1024,
        isAnimated: true,
      });
    }
  }

  // 3. Stickers (PNG/APNG/GIF native pass-through; Lottie -> text metadata only)
  const stickers: Sticker[] = [
    ...params.message.stickers.values(),
    ...(params.extraStickers ?? []),
  ];
  for (const sticker of stickers) {
    if (items.length >= caps.maxAttachmentsPerTurn) {
      skippedCount += 1;
      continue;
    }
    if (sticker.format === StickerFormatType.Lottie) {
      const tags = sticker.tags ? ` (${sticker.tags})` : '';
      const desc = sticker.description ? ` — ${sticker.description}` : '';
      items.push({
        kind: 'sticker',
        url: '',
        mimeType: 'text/plain',
        fileName: `${sticker.name}.lottie`,
        sizeBytes: 0,
        metadataText: `[Animated Lottie Sticker: "${sticker.name}"${tags}${desc}]`,
      });
      continue;
    }
    const isGif = sticker.format === StickerFormatType.GIF;
    const isApng = sticker.format === StickerFormatType.APNG;
    const mime = isGif ? 'image/gif' : 'image/png';
    items.push({
      kind: 'sticker',
      url: sticker.url,
      mimeType: mime,
      fileName: `${sticker.name}.${isGif ? 'gif' : 'png'}`,
      sizeBytes: 512 * 1024,
      isAnimated: isGif || isApng,
      metadataText: isApng ? `[Animated APNG Sticker: "${sticker.name}"]` : undefined,
    });
  }

  // 4. Custom emojis (cap 5 per message)
  let emojiCount = 0;
  const seenEmojiIds = new Set<string>();
  for (const match of params.message.content.matchAll(CUSTOM_EMOJI_RE)) {
    if (emojiCount >= caps.maxCustomEmojisPerTurn) break;
    const isAnimated = match[1] === 'a';
    const name = match[2] ?? 'emoji';
    const id = match[3];
    if (!id || seenEmojiIds.has(id)) continue;
    seenEmojiIds.add(id);
    emojiCount += 1;
    const ext = isAnimated ? 'gif' : 'png';
    items.push({
      kind: 'emoji',
      url: `https://cdn.discordapp.com/emojis/${id}.${ext}`,
      mimeType: isAnimated ? 'image/gif' : 'image/png',
      fileName: `${name}.${ext}`,
      sizeBytes: 128 * 1024,
      isAnimated,
    });
  }

  return { items, skippedCount, warnings };
}
