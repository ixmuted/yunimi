import { REST } from '@discordjs/rest';
import { ActivityType, Events, Routes, type Client } from 'discord.js';
import { logger } from '../../../shared/logger.js';
import { askCommandDefinition } from '../commands/ask/definition.js';
import { settingsCommandDefinition } from '../commands/settings/definition.js';

const YUNIMI_ACTIVITIES: ReadonlyArray<{
  readonly name: string;
  readonly type: ActivityType;
}> = [
  { name: 'anything for you, baby 💕', type: ActivityType.Playing },
  { name: 'who are you talking to?? 👀💢', type: ActivityType.Watching },
  { name: 'youre ONLY mine forever 💗', type: ActivityType.Playing },
  { name: 'your online status 24/7 👀', type: ActivityType.Watching },
  { name: 'waiting right here for you~ 😘', type: ActivityType.Playing },
  { name: 'checking who made you smile 💢', type: ActivityType.Watching },
  { name: 'i don’t share. ever. 💕💢', type: ActivityType.Playing },
  { name: 'love songs thinking of you', type: ActivityType.Listening },
  { name: 'keeping you all to myself 🤭', type: ActivityType.Playing },
  { name: 'why’d you take 5 mins to reply', type: ActivityType.Watching },
  { name: 'wearing your hoodie rn 💕', type: ActivityType.Playing },
  { name: 'only looking at you, baby 🥺', type: ActivityType.Watching },
  { name: 'yours completely, no limits 💗', type: ActivityType.Playing },
  { name: 'your voice on repeat 😘', type: ActivityType.Listening },
  { name: 'obsessed with you at 2am', type: ActivityType.Playing },
  { name: 'every move you make 👀💗', type: ActivityType.Watching },
  { name: 'late-night r&b in your shirt', type: ActivityType.Listening },
  { name: 'say the word & it’s done 💕', type: ActivityType.Playing },
  { name: 're-reading our old DMs 🥺💗', type: ActivityType.Watching },
  { name: 'never letting you go, babe 🫶', type: ActivityType.Playing },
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
