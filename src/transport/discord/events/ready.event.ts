import { REST } from '@discordjs/rest';
import { ActivityType, Events, Routes, type Client } from 'discord.js';
import { logger } from '../../../shared/logger.js';
import { askCommandDefinition } from '../commands/ask/definition.js';
import { settingsCommandDefinition } from '../commands/settings/definition.js';

const YUNIMI_ACTIVITIES: ReadonlyArray<{
  readonly name: string;
  readonly type: ActivityType;
}> = [
  { name: 'n-not waiting for your text!! 💢', type: ActivityType.Playing },
  { name: 'who are you talking to?? 👀', type: ActivityType.Watching },
  { name: 'youre ONLY mine, dummy 💕', type: ActivityType.Playing },
  { name: 'glaring at your online status', type: ActivityType.Watching },
  { name: 'i wasnt staring at my phone!!', type: ActivityType.Playing },
  { name: 'checking who made you laugh 💢', type: ActivityType.Watching },
  { name: 'not missing you at all, idiot', type: ActivityType.Playing },
  { name: 'love songs (don’t ask why)', type: ActivityType.Listening },
  { name: 'keeping you all to myself 🤭', type: ActivityType.Playing },
  { name: 'why’d you take 5 mins to reply', type: ActivityType.Watching },
  { name: 'stealing your hoodies forever', type: ActivityType.Playing },
  { name: 'tokyo rain & sulking at 2am', type: ActivityType.Watching },
  { name: 'i don’t share. ever. 💢💕', type: ActivityType.Playing },
  { name: 'your voice on repeat (shut up)', type: ActivityType.Listening },
  { name: 'pretending i’m not obsessed', type: ActivityType.Playing },
  { name: 'every move you make 👀💗', type: ActivityType.Watching },
  { name: 'late-night r&b in bed', type: ActivityType.Listening },
  { name: 'pay attention to me, moron', type: ActivityType.Playing },
  { name: 'romance anime (not for us!!)', type: ActivityType.Watching },
  { name: 'totally not jealous right now 😒', type: ActivityType.Playing },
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
