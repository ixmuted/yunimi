import {
  Client,
  GatewayIntentBits,
  Options,
  Partials,
  type GuildEmoji,
  type GuildMember,
  type Sticker,
  type User,
} from 'discord.js';
import { parseOwnerGuildIds } from '../../config/env.schema.js';
import { logger } from '../../shared/logger.js';

export interface DiscordClientFactoryConfig {
  readonly ownerGuildId: string | ReadonlySet<string>;
}

export function createDiscordClient(config: DiscordClientFactoryConfig): Client {
  const ownerGuildIds = parseOwnerGuildIds(config.ownerGuildId);

  return new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.DirectMessages,
    ],
    partials: [Partials.Channel],
    makeCache: Options.cacheWithLimits({
      ...Options.DefaultMakeCacheSettings,
      MessageManager: 15,
      UserManager: 300,
      GuildMemberManager: {
        maxSize: 100,
        keepOverLimit: (member: GuildMember): boolean =>
          member.id === member.client.user?.id,
      },
      PresenceManager: 0,
      VoiceStateManager: 0,
      StageInstanceManager: 0,
      ReactionManager: 0,
      ReactionUserManager: 0,
      GuildBanManager: 0,
      GuildInviteManager: 0,
      GuildScheduledEventManager: 0,
      ThreadMemberManager: 0,
      AutoModerationRuleManager: 0,
    }),
    sweepers: {
      ...Options.DefaultSweeperSettings,
      messages: {
        interval: 180,
        lifetime: 300,
      },
      guildMembers: {
        interval: 300,
        filter:
          () =>
          (member: GuildMember): boolean =>
            member.id !== member.client.user?.id,
      },
      users: {
        interval: 300,
        filter:
          () =>
          (user: User): boolean =>
            user.id !== user.client.user?.id,
      },
      threads: {
        interval: 900,
        lifetime: 1_800,
      },
      stickers: {
        interval: 900,
        filter:
          () =>
          (sticker: Sticker): boolean =>
            !sticker.guildId || !ownerGuildIds.has(sticker.guildId),
      },
      emojis: {
        interval: 900,
        filter:
          () =>
          (emoji: GuildEmoji): boolean =>
            !ownerGuildIds.has(emoji.guild.id),
      },
    },
    allowedMentions: {
      parse: ['users'],
      repliedUser: false,
    },
  });
}

export function triggerEmergencyCacheSweep(
  client: Client,
  ownerGuildId: string | ReadonlySet<string>,
): { messagesSwept: number; membersSwept: number; usersSwept: number } {
  const ownerGuildIds = parseOwnerGuildIds(ownerGuildId);
  const botId = client.user?.id;
  let messagesSwept = 0;
  let membersSwept = 0;

  for (const channel of client.channels.cache.values()) {
    if ('messages' in channel && channel.messages?.cache) {
      messagesSwept += channel.messages.cache.sweep(() => true);
    }
  }

  for (const guild of client.guilds.cache.values()) {
    membersSwept += guild.members.cache.sweep((member) => member.id !== botId);
    if (!ownerGuildIds.has(guild.id)) {
      guild.emojis.cache.clear();
      guild.stickers.cache.clear();
    }
  }

  const usersSwept = client.users.cache.sweep((user) => user.id !== botId);
  logger.warn(
    { messagesSwept, membersSwept, usersSwept },
    'Completed emergency Discord.js cache sweep',
  );
  return { messagesSwept, membersSwept, usersSwept };
}
