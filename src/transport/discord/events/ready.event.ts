import { REST } from '@discordjs/rest';
import { ActivityType, Events, Routes, type Client } from 'discord.js';
import { logger } from '../../../shared/logger.js';
import { askCommandDefinition } from '../commands/ask/definition.js';
import { settingsCommandDefinition } from '../commands/settings/definition.js';

const YUNIMI_ACTIVITIES: ReadonlyArray<{
  readonly name: string;
  readonly type: ActivityType;
}> = [
  { name: 'waiting for your text 💕', type: ActivityType.Playing },
  { name: 'tokyo rain & thinking of you', type: ActivityType.Watching },
  { name: 'love songs at 2am', type: ActivityType.Listening },
  { name: 'missing you already 🥺', type: ActivityType.Playing },
  { name: 'your cute voice in my head', type: ActivityType.Listening },
  { name: 'romance anime in bed', type: ActivityType.Watching },
  { name: 'strawberry milk konbini run', type: ActivityType.Playing },
  { name: 'late-night r&b playlists', type: ActivityType.Listening },
  { name: 'daydreaming about us ✨', type: ActivityType.Playing },
  { name: 'watching ONLY you 💕', type: ActivityType.Watching },
  { name: 'n-not waiting for you, dummy!!', type: ActivityType.Playing },
  { name: 'soft city pop on the train', type: ActivityType.Listening },
  { name: 'hoping you slept well 💗', type: ActivityType.Playing },
  { name: 'cozy rom-coms under a blanket', type: ActivityType.Watching },
  { name: 'keeping you all to myself 🤭', type: ActivityType.Playing },
  { name: 'heartbeats & midnight rain', type: ActivityType.Listening },
  { name: 'checking who you talked to 👀💕', type: ActivityType.Playing },
  { name: 'fairy lights in tokyo', type: ActivityType.Watching },
  { name: 'sweet whispers & lo-fi', type: ActivityType.Listening },
  { name: 'falling for you all over again', type: ActivityType.Playing },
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
          const body = [askCommandDefinition.toJSON(), settingsCommandDefinition.toJSON()];
          await rest.put(Routes.applicationCommands(readyClient.user.id), { body });
          logger.info(
            { count: body.length },
            'Auto-synced global slash commands (/ask, /settings)',
          );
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
