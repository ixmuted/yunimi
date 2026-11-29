import {
  ComponentType,
  MessageReferenceType,
  type Attachment,
  type Embed,
  type Message,
  type Sticker,
} from 'discord.js';

export interface ExtractedForwardSnapshot {
  readonly content: string;
  readonly embedsText?: string;
  readonly componentsText?: string;
  readonly timestampIso?: string;
  readonly attachments: readonly Attachment[];
  readonly stickers: readonly Sticker[];
  readonly embeds: readonly Embed[];
}

export interface ForwardExtractionResult {
  readonly isForward: boolean;
  readonly snapshots: readonly ExtractedForwardSnapshot[];
  readonly attachments: readonly Attachment[];
  readonly stickers: readonly Sticker[];
  readonly embeds: readonly Embed[];
}

interface GenericComponentNode {
  readonly type?: number;
  readonly content?: string;
  readonly components?: readonly GenericComponentNode[];
  readonly accessory?: GenericComponentNode;
}

export function extractComponentsText(components: readonly unknown[] | undefined): string[] {
  if (!components || components.length === 0) return [];
  const lines: string[] = [];

  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    const comp = node as GenericComponentNode;
    if (comp.type === ComponentType.TextDisplay && typeof comp.content === 'string') {
      const trimmed = comp.content.trim();
      if (trimmed) lines.push(trimmed);
    }
    if (comp.accessory) walk(comp.accessory);
    if (Array.isArray(comp.components)) {
      for (const child of comp.components) walk(child);
    }
  };

  for (const root of components) walk(root);
  return lines;
}

export function extractEmbedsText(embeds: readonly Embed[] | undefined): string[] {
  if (!embeds || embeds.length === 0) return [];
  const parts: string[] = [];

  for (const embed of embeds) {
    const lines: string[] = [];
    if (embed.author?.name) lines.push(`Author: ${embed.author.name}`);
    if (embed.title) lines.push(`Title: ${embed.title}`);
    if (embed.description) lines.push(embed.description);
    if (embed.fields?.length) {
      for (const field of embed.fields) {
        lines.push(`${field.name}: ${field.value}`);
      }
    }
    if (embed.footer?.text) lines.push(`Footer: ${embed.footer.text}`);
    if (lines.length > 0) parts.push(`[Embed]\n${lines.join('\n')}`);
  }
  return parts;
}

export function extractForwards(
  message: Message,
  allowMedia: boolean,
): ForwardExtractionResult {
  const isForward =
    message.reference?.type === MessageReferenceType.Forward ||
    message.messageSnapshots.size > 0;

  if (!isForward || message.messageSnapshots.size === 0) {
    return {
      isForward: false,
      snapshots: [],
      attachments: [],
      stickers: [],
      embeds: [],
    };
  }

  const snapshots: ExtractedForwardSnapshot[] = [];
  const allAttachments: Attachment[] = [];
  const allStickers: Sticker[] = [];
  const allEmbeds: Embed[] = [];

  for (const snap of message.messageSnapshots.values()) {
    const embedLines = extractEmbedsText(snap.embeds);
    const compLines = extractComponentsText(snap.components as readonly unknown[] | undefined);

    const snapAttachments = allowMedia ? Array.from(snap.attachments.values()) : [];
    const snapStickers = allowMedia ? Array.from(snap.stickers.values()) : [];
    const snapEmbeds = allowMedia ? [...snap.embeds] : [];

    allAttachments.push(...snapAttachments);
    allStickers.push(...snapStickers);
    allEmbeds.push(...snapEmbeds);

    snapshots.push({
      content: snap.content?.trim() ?? '',
      embedsText: embedLines.length > 0 ? embedLines.join('\n') : undefined,
      componentsText: compLines.length > 0 ? compLines.join('\n') : undefined,
      timestampIso: snap.createdAt ? snap.createdAt.toISOString() : undefined,
      attachments: snapAttachments,
      stickers: snapStickers,
      embeds: snapEmbeds,
    });
  }

  return {
    isForward: true,
    snapshots,
    attachments: allAttachments,
    stickers: allStickers,
    embeds: allEmbeds,
  };
}
