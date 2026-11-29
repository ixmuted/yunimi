// Pure hexagonal port — ZERO discord.js imports.

export const TRACKED_DISCORD_PERMS = [
  'Administrator',
  'ManageGuild',
  'ManageMessages',
  'ManageThreads',
  'CreatePublicThreads',
  'SendMessages',
  'SendMessagesInThreads',
  'SendPolls',
  'AddReactions',
  'EmbedLinks',
  'ViewChannel',
] as const;

export type DiscordPermName = (typeof TRACKED_DISCORD_PERMS)[number];

export type ActionResult<T = void> =
  | { ok: true; data: T }
  | { ok: false; error: string; discordCode?: number };

export type AutoArchiveMinutes = 60 | 1440 | 4320 | 10080;

export interface CreateThreadOptions {
  name: string;
  startMessageId?: string;
  autoArchiveDuration?: AutoArchiveMinutes;
  starterContent?: string;
}

export interface CreatePollOptions {
  question: string;
  answers: readonly string[];
  durationHours: number;
  allowMultiselect?: boolean;
}

export interface UserProfileSnapshot {
  userId: string;
  username: string;
  displayName: string;
  isBot: boolean;
  createdAt: string;
  joinedAt: string | null;
  roles: string[];
  badges: string[];
  isBoosting: boolean;
}

export interface ServerInfoSnapshot {
  guildId: string;
  name: string;
  ownerId: string;
  memberCount: number;
  boostTier: number;
  boostCount: number;
  textChannels: number;
  voiceChannels: number;
  forumChannels: number;
  roleCount: number;
  emojiCount: number;
  stickerCount: number;
  createdAt: string;
}

export interface ChannelInfoSnapshot {
  channelId: string;
  name: string;
  type: string;
  topic: string | null;
  nsfw: boolean;
  parentName: string | null;
  rateLimitPerUser: number;
  isThread: boolean;
  createdAt: string | null;
}

export interface ServerEmojiEntry {
  id: string;
  name: string;
  animated: boolean;
  mention: string;
}

export interface ServerStickerEntry {
  id: string;
  name: string;
  description: string | null;
  tags: string | null;
}

export interface TranscriptMessage {
  id: string;
  authorName: string;
  content: string;
  timestampIso: string;
}

export interface IDiscordActionsPort {
  pinMessage(channelId: string, messageId: string): Promise<ActionResult<{ messageId: string }>>;
  createThread(
    channelId: string,
    opts: CreateThreadOptions,
  ): Promise<ActionResult<{ threadId: string; name: string }>>;
  createPoll(
    channelId: string,
    opts: CreatePollOptions,
  ): Promise<ActionResult<{ messageId: string }>>;
  sendDirectMessage(
    guildId: string,
    targetUserId: string,
    content: string,
  ): Promise<ActionResult<{ messageId: string }>>;
  sendChannelMessage(
    guildId: string,
    channelId: string,
    content: string,
    allowedChannels: ReadonlySet<string>,
  ): Promise<ActionResult<{ messageId: string }>>;
  editBotMessage(
    channelId: string,
    messageId: string,
    newContent: string,
  ): Promise<ActionResult<{ messageId: string }>>;
  deleteBotMessage(
    channelId: string,
    messageId: string,
  ): Promise<ActionResult<{ messageId: string }>>;
  addReaction(
    channelId: string,
    messageId: string,
    emoji: string,
  ): Promise<ActionResult<{ emoji: string }>>;
  getUserProfile(
    guildId: string,
    targetUserId: string,
  ): Promise<ActionResult<UserProfileSnapshot>>;
  getServerInfo(guildId: string): Promise<ActionResult<ServerInfoSnapshot>>;
  getChannelInfo(
    channelId: string,
    callerUserId: string,
  ): Promise<ActionResult<ChannelInfoSnapshot>>;
  listServerEmojis(
    guildId: string,
  ): Promise<ActionResult<{ emojis: ServerEmojiEntry[]; totalCount: number; truncated: boolean }>>;
  listServerStickers(
    guildId: string,
  ): Promise<ActionResult<{ stickers: ServerStickerEntry[] }>>;
  fetchRecentTextMessages(
    channelId: string,
    callerUserId: string,
    limit: number,
  ): Promise<ActionResult<{ channelName: string; messages: TranscriptMessage[] }>>;
  fetchTextMessagesAround(
    guildId: string | null,
    channelId: string,
    messageId: string,
    callerUserId: string,
    radius?: number,
  ): Promise<
    ActionResult<{
      channelName: string;
      targetFound: boolean;
      aboveCount: number;
      belowCount: number;
      messages: TranscriptMessage[];
    }>
  >;
}
