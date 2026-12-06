import {
  ChannelType,
  Events,
  PermissionsBitField,
  type Client,
  type Guild,
  type TextChannel,
} from 'discord.js';
import { logger } from '../../../shared/logger.js';

function findWelcomeChannel(guild: Guild): TextChannel | null {
  const me = guild.members.me;
  if (!me) return null;

  const canSend = (ch: TextChannel): boolean =>
    ch.permissionsFor(me).has([
      PermissionsBitField.Flags.ViewChannel,
      PermissionsBitField.Flags.SendMessages,
    ]);

  if (guild.systemChannel?.type === ChannelType.GuildText && canSend(guild.systemChannel)) {
    return guild.systemChannel;
  }

  for (const ch of guild.channels.cache.values()) {
    if (ch.type === ChannelType.GuildText && canSend(ch)) {
      return ch;
    }
  }
  return null;
}

/**
 * Lumin-style welcome message when Yunimi joins a new server.
 * Out of the box, Yunimi responds immediately to @mentions, replies, and /ask in any channel
 * until an admin restricts channels or enables continuous-reply via /settings.
 */
export function registerGuildCreateEvent(
  client: Client,
  ownerGuildIds?: ReadonlySet<string>,
): void {
  client.on(Events.GuildCreate, (guild: Guild) => {
    void (async () => {
      try {
        logger.info({ guildId: guild.id, guildName: guild.name }, 'Joined new guild');
        const channel = findWelcomeChannel(guild);
        if (!channel) return;
        const isOwner = Boolean(ownerGuildIds?.has(guild.id));

        await channel.send({
          content:
            `Thanks for adding me to **${guild.name}**! ` +
            `Ping me or use \`/ask\` to start chatting, and use \`/settings\` to configure channels, format, or ${isOwner ? 'memory' : 'persona'}.`,
          allowedMentions: { parse: [] },
        });
      } catch (err) {
        logger.warn({ err, guildId: guild.id }, 'Failed to send guildCreate welcome message');
      }
    })();
  });
}
