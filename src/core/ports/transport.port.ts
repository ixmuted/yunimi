import type { ToolSideEffectCollector } from '../agent/tools/tool.types.js';
import type { DiscordPermName } from './discord-actions.port.js';
import type { LlmCitation } from './llm.port.js';
import type { LiveMemberRoles } from './memory.port.js';
import type { ResponseFormat } from './storage.port.js';

export type NormalizedMediaKind =
  | 'image'
  | 'gif'
  | 'video'
  | 'audio'
  | 'voice'
  | 'document'
  | 'sticker'
  | 'emoji';

export interface NormalizedMediaItem {
  kind: NormalizedMediaKind;
  url: string;
  mimeType: string;
  fileName: string;
  sizeBytes: number;
  durationSeconds?: number;
  isAnimated?: boolean;
  metadataText?: string;
}

export interface NormalizedReplyContext {
  messageId: string;
  authorId: string;
  authorName: string;
  authorUsername: string;
  authorNickname?: string | null;
  authorGlobalName?: string | null;
  timestampIso: string;
  content: string;
  embedsText?: string;
  forwardedText?: string;
  media: NormalizedMediaItem[];
}

export interface NormalizedForwardContext {
  content: string;
  embedsText?: string;
  componentsText?: string;
  timestampIso?: string;
  media: NormalizedMediaItem[];
}

export interface NormalizedMessage {
  messageId: string;
  channelId: string;
  channelName?: string;
  guildId: string | null;
  guildName?: string;
  isDm: boolean;
  isOwnerGuild: boolean;
  isOwnerUser?: boolean;
  authorId: string;
  authorName: string;
  authorUsername: string;
  authorNickname?: string | null;
  authorGlobalName?: string | null;
  timestampIso: string;
  content: string;
  cleanContent: string;
  mentionsBlock?: string;
  mentionedUserIds: string[];
  mentionedUsers?: Array<{
    id: string;
    username?: string;
    displayName?: string;
    nickname?: string | null;
    globalName?: string | null;
  }>;
  liveRoles: LiveMemberRoles[];
  callerPermissions?: ReadonlySet<DiscordPermName>;
  botPermissions?: ReadonlySet<DiscordPermName>;
  replyContext?: NormalizedReplyContext;
  forwards: NormalizedForwardContext[];
  pollText?: string;
  v2ComponentsText?: string;
  media: NormalizedMediaItem[];
  skippedMediaCount: number;
  mediaWarnings: string[];
  detectedUrls: string[];
  isDirectMention: boolean;
}

export interface StreamFinalizeOptions {
  format?: ResponseFormat;
  citations?: LlmCitation[];
  footerText?: string;
  sideEffects?: ToolSideEffectCollector;
}

export interface StreamReplyHandle {
  update(content: string): Promise<void>;
  finalize(content: string, options?: StreamFinalizeOptions): Promise<void>;
  fail(message: string): Promise<void>;
  stopTyping(): void;
}

export interface ITransportPort {
  startStreamReply(
    message: NormalizedMessage,
    format: ResponseFormat,
  ): Promise<StreamReplyHandle>;
  sendNotice(
    channelId: string,
    replyToMessageId: string | undefined,
    content: string,
    isError?: boolean,
  ): Promise<void>;
}
