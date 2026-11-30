import type { Message } from 'discord.js';
import { parseOwnerGuildIds } from '../../../config/env.schema.js';
import { LIMITS } from '../../../config/limits.config.js';

export type GuildCapabilityMode = 'multimodal' | 'text-only';

export interface OwnerMediaCaps {
  readonly maxAttachmentsPerTurn: number;
  readonly maxCustomEmojisPerTurn: number;
  readonly maxInlineBytes: number;
  readonly maxStreamBytes: number;
  readonly maxVideoDurationSec: number;
  readonly agenticVideoThresholdSec: number;
  readonly maxAudioDurationSec: number;
  readonly maxDocPagesPerSlice: number;
}

export interface GuildCapabilityDecision {
  readonly mode: GuildCapabilityMode;
  readonly allowMedia: boolean;
  readonly isOwnerGuild: boolean;
  readonly caps: OwnerMediaCaps | null;
}

const DEFAULT_OWNER_CAPS: OwnerMediaCaps = {
  maxAttachmentsPerTurn: LIMITS.MEDIA.MAX_ATTACHMENTS_PER_TURN,
  maxCustomEmojisPerTurn: LIMITS.MEDIA.MAX_CUSTOM_EMOJIS_PER_TURN,
  maxInlineBytes: LIMITS.MEDIA.MAX_INLINE_BYTES,
  maxStreamBytes: LIMITS.MEDIA.MAX_FILES_API_BYTES,
  maxVideoDurationSec: LIMITS.MEDIA.MAX_VIDEO_DURATION_SEC,
  agenticVideoThresholdSec: LIMITS.MEDIA.VIDEO_AGENTIC_THRESHOLD_SEC,
  maxAudioDurationSec: LIMITS.MEDIA.MAX_AUDIO_DURATION_SEC,
  maxDocPagesPerSlice: LIMITS.MEDIA.DOC_PAGES_PER_SLICE,
};

const CUSTOM_EMOJI_ONLY_RE = /^(?:\s*<a?:\w+:\d+>\s*)+$/;
const TENOR_GIPHY_URL_RE =
  /^https?:\/\/(?:www\.)?(?:tenor\.com\/view\/|media\.tenor\.com\/|giphy\.com\/gifs\/|media\.giphy\.com\/)\S+$/i;

export class GuildCapabilityGate {
  private readonly ownerGuildIds: ReadonlySet<string>;

  constructor(
    ownerGuildIds: string | ReadonlySet<string>,
    private readonly caps: OwnerMediaCaps = DEFAULT_OWNER_CAPS,
  ) {
    this.ownerGuildIds = parseOwnerGuildIds(ownerGuildIds);
  }

  evaluate(guildId: string | null | undefined): GuildCapabilityDecision {
    const isOwnerGuild = Boolean(guildId && this.ownerGuildIds.has(guildId));
    if (isOwnerGuild) {
      return {
        mode: 'multimodal',
        allowMedia: true,
        isOwnerGuild: true,
        caps: this.caps,
      };
    }
    return {
      mode: 'text-only',
      allowMedia: false,
      isOwnerGuild: false,
      caps: null,
    };
  }

  isMediaOnlyWithoutText(
    message: Message,
    cleanedText: string,
    hasTextFromReplyOrForward: boolean,
  ): boolean {
    if (hasTextFromReplyOrForward) return false;
    const trimmed = cleanedText.trim();
    const hasMedia =
      message.attachments.size > 0 ||
      message.stickers.size > 0 ||
      CUSTOM_EMOJI_ONLY_RE.test(trimmed) ||
      TENOR_GIPHY_URL_RE.test(trimmed);

    if (!hasMedia) return false;
    if (trimmed.length === 0) return true;
    return CUSTOM_EMOJI_ONLY_RE.test(trimmed) || TENOR_GIPHY_URL_RE.test(trimmed);
  }
}
