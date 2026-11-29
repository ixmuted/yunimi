import { REST } from '@discordjs/rest';
import { Routes } from 'discord.js';
import { loadEnv } from '../src/config/env.schema.js';
import { logger } from '../src/shared/logger.js';
import { askCommandDefinition } from '../src/transport/discord/commands/ask/definition.js';
import { settingsCommandDefinition } from '../src/transport/discord/commands/settings/definition.js';
import { timezoneCommandDefinition } from '../src/transport/discord/commands/timezone/definition.js';

async function main(): Promise<void> {
  const env = loadEnv();
  const rest = new REST({ version: '10' }).setToken(env.DISCORD_TOKEN);
  const body = [
    askCommandDefinition.toJSON(),
    timezoneCommandDefinition.toJSON(),
    settingsCommandDefinition.toJSON(),
  ];

  logger.info({ count: body.length }, 'Registering global slash commands');
  await rest.put(Routes.applicationCommands(env.DISCORD_CLIENT_ID), { body });
  logger.info('Successfully registered /ask, /timezone, and /settings commands');
}

main().catch((err) => {
  logger.fatal({ err }, 'Failed to register Discord commands');
  process.exit(1);
});
