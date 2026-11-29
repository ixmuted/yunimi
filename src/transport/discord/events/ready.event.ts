import { REST } from '@discordjs/rest';
import { ActivityType, Events, Routes, type Client } from 'discord.js';
import { logger } from '../../../shared/logger.js';
import { askCommandDefinition } from '../commands/ask/definition.js';
import { settingsCommandDefinition } from '../commands/settings/definition.js';

const YUNIMI_ACTIVITIES: ReadonlyArray<{
  readonly name: string;
  readonly type: ActivityType;
}> = [
  { name: 'anime', type: ActivityType.Watching },
  { name: 'homework help', type: ActivityType.Listening },
  { name: 'house manager', type: ActivityType.Playing },
  { name: 'cooking shows', type: ActivityType.Watching },
  { name: 'study playlists', type: ActivityType.Listening },
  { name: 'with my brother', type: ActivityType.Playing },
  { name: 'slice of life', type: ActivityType.Watching },
  { name: 'your problems', type: ActivityType.Listening },
  { name: 'mom friend', type: ActivityType.Playing },
  { name: 'school drama', type: ActivityType.Watching },
  { name: 'complaints', type: ActivityType.Listening },
  { name: 'cleaning up', type: ActivityType.Playing },
  { name: 'romance anime', type: ActivityType.Watching },
  { name: 'gossip', type: ActivityType.Listening },
  { name: 'video games', type: ActivityType.Playing },
  { name: 'cute things', type: ActivityType.Watching },
  { name: 'your excuses', type: ActivityType.Listening },
  { name: 'student council', type: ActivityType.Playing },
  { name: 'my friends', type: ActivityType.Watching },
  { name: 'your stories', type: ActivityType.Listening },
  { name: 'therapist', type: ActivityType.Playing },
  { name: 'people', type: ActivityType.Watching },
  { name: 'j-pop', type: ActivityType.Listening },
  { name: 'big sister', type: ActivityType.Playing },
  { name: 'over you', type: ActivityType.Watching },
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
