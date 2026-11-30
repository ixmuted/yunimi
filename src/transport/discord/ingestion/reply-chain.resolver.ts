import {
  MessageReferenceType,
  type Attachment,
  type Embed,
  type Message,
  type Sticker,
} from 'discord.js';
import { logger } from '../../../shared/logger.js';
import {
  extractComponentsText,
  extractEmbedsText,
  extractForwards,
} from './forward-extractor.js';
import { resolveMentions } from './mention.resolver.js';

export interface ResolvedReplyChain {
  readonly messageId: string;
  readonly authorId: string;
  readonly authorName: string;
  readonly authorUsername: string;
  readonly timestampIso: string;
  readonly content: string;
  readonly embedsText?: string;
  readonly forwardedText?: string;
  readonly attachments: readonly Attachment[];
  readonly stickers: readonly Sticker[];
  readonly embeds: readonly Embed[];
}

export async function resolveReplyChain(
  message: Message,
  allowMedia: boolean,
  botUserId: string | undefined,
  prefetchedReference?: Message | null,
): Promise<ResolvedReplyChain | null> {
  if (!message.reference?.messageId) return null;
  if (message.reference.type === MessageReferenceType.Forward) return null;

  let referenced: Message;
  try {
    referenced = prefetchedReference ?? (await message.fetchReference());
  } catch (err) {
    logger.debug(
      { messageId: message.id, referenceId: message.reference.messageId, err },
      'Unable to fetch referenced reply message',
    );
    return null;
  }

  const authorName =
    referenced.member?.displayName ??
    referenced.author.displayName ??
    referenced.author.username;

  const resolvedText = referenced.content.trim()
    ? resolveMentions(referenced.content, referenced, botUserId).cleanedText
    : '';

  const embedLines = extractEmbedsText(referenced.embeds);
  const compLines = extractComponentsText(referenced.components as readonly unknown[] | undefined);
  const nestedForwards = extractForwards(referenced, allowMedia);

  const combinedContent = [resolvedText, ...compLines].filter(Boolean).join('\n').trim();
  const forwardedText = nestedForwards.snapshots
    .map((s) => [s.content, s.embedsText, s.componentsText].filter(Boolean).join('\n'))
    .filter(Boolean)
    .join('\n\n');

  return {
    messageId: referenced.id,
    authorId: referenced.author.id,
    authorName,
    authorUsername: referenced.author.username,
    timestampIso: referenced.createdAt.toISOString(),
    content: combinedContent,
    embedsText: embedLines.length > 0 ? embedLines.join('\n') : undefined,
    forwardedText: forwardedText || undefined,
    attachments: allowMedia
      ? [...referenced.attachments.values(), ...nestedForwards.attachments]
      : [],
    stickers: allowMedia
      ? [...referenced.stickers.values(), ...nestedForwards.stickers]
      : [],
    embeds: allowMedia ? [...referenced.embeds, ...nestedForwards.embeds] : [],
  };
}
