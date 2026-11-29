import { Events, type Client } from 'discord.js';
import { logger } from '../../../shared/logger.js';

export function registerReadyEvent(client: Client): void {
  client.once(Events.ClientReady, (readyClient) => {
    logger.info(
      {
        userTag: readyClient.user.tag,
        userId: readyClient.user.id,
        guilds: readyClient.guilds.cache.size,
      },
      'Yunimi Discord gateway ready',
    );
  });
}
