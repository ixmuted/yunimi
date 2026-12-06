import { REST } from '@discordjs/rest';
import { ActivityType, Events, Routes, type Client } from 'discord.js';
import { logger } from '../../../shared/logger.js';
import { askCommandDefinition } from '../commands/ask/definition.js';
import { settingsCommandDefinition } from '../commands/settings/definition.js';

const YUNIMI_ACTIVITIES: ReadonlyArray<{
  readonly name: string;
  readonly type: ActivityType;
}> = [
  { name: 'tokyo rain at 2am', type: ActivityType.Watching },
  { name: 'your terrible excuses', type: ActivityType.Listening },
  { name: 'spot the liar', type: ActivityType.Playing },
  { name: 'people embarrass themselves', type: ActivityType.Watching },
  { name: 'midnight train playlists', type: ActivityType.Listening },
  { name: 'ignoring my uni work', type: ActivityType.Playing },
  { name: 'true crime docs', type: ActivityType.Watching },
  { name: 'your bad takes', type: ActivityType.Listening },
  { name: 'konbini iced coffee run', type: ActivityType.Playing },
  { name: 'weird medical rabbit holes', type: ActivityType.Watching },
  { name: 'petty server drama', type: ActivityType.Listening },
  { name: 'mind games', type: ActivityType.Playing },
  { name: 'sleep-deprived idiots', type: ActivityType.Watching },
  { name: 'headphones on, do not disturb', type: ActivityType.Listening },
  { name: 'judging you silently', type: ActivityType.Playing },
  { name: 'late-night anime', type: ActivityType.Watching },
  { name: 'city pop at 1am', type: ActivityType.Listening },
  { name: 'unbothered simulator', type: ActivityType.Playing },
  { name: 'people make bad choices', type: ActivityType.Watching },
  { name: 'true crime podcasts', type: ActivityType.Listening },
];

const ACTIVITY_ROTATE_MS = 10 * 60_000;

export function registerReadyEvent(client: Client, discordToken?: string): void {
  client.once(Events.ClientReady, (readyClient) => {
    logger.info(
      {
        userTag: readyClient.user.tag,
        userId: readyClient.user.id,
        guilds: readyClient.guilds.cache.size,
      },
      'Yunimi Discord gateway ready',
    );

    // Auto-sync global slash commands on startup (no manual build-command step needed)
    if (discordToken) {
      void (async () => {
        try {
          const rest = new REST({ version: '10' }).setToken(discordToken);
          const body = [
            askCommandDefinition.toJSON(),
            settingsCommandDefinition.toJSON(),
          ];
          await rest.put(Routes.applicationCommands(readyClient.user.id), { body });
          logger.info({ count: body.length }, 'Auto-synced global slash commands (/ask, /settings)');
        } catch (err) {
          logger.error({ err }, 'Failed to auto-sync slash commands on startup');
        }
      })();
    }

    let idx = Math.floor(Math.random() * YUNIMI_ACTIVITIES.length);
    const applyActivity = () => {
      const act = YUNIMI_ACTIVITIES[idx % YUNIMI_ACTIVITIES.length]!;
      idx += 1;
      readyClient.user.setPresence({
        activities: [{ name: act.name, type: act.type }],
        status: 'online',
      });
    };

    applyActivity();
    const timer = setInterval(applyActivity, ACTIVITY_ROTATE_MS);
    timer.unref();
  });
}
