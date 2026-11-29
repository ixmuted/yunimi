import { REST } from '@discordjs/rest';
import { Routes } from 'discord.js';
import { loadEnv } from '../src/config/env.schema.js';
import { logger } from '../src/shared/logger.js';
import { askCommandDefinition } from '../src/transport/discord/commands/ask/definition.js';
import { memoryCommandDefinition } from '../src/transport/discord/commands/memory/definition.js';
import { serverMemoryCommandDefinition } from '../src/transport/discord/commands/server-memory/definition.js';
import { settingsCommandDefinition } from '../src/transport/discord/commands/settings/definition.js';
import { summaryCommandDefinition } from '../src/transport/discord/commands/summary/definition.js';
import { timezoneCommandDefinition } from '../src/transport/discord/commands/timezone/definition.js';

async function main(): Promise<void> {
  const env = loadEnv();
  const rest = new REST({ version: '10' }).setToken(env.DISCORD_TOKEN);
  const body = [
    askCommandDefinition.toJSON(),
    timezoneCommandDefinition.toJSON(),
    settingsCommandDefinition.toJSON(),
    memoryCommandDefinition.toJSON(),
    serverMemoryCommandDefinition.toJSON(),
    summaryCommandDefinition.toJSON(),
  ];

  logger.info({ count: body.length }, 'Registering global slash commands');
  await rest.put(Routes.applicationCommands(env.DISCORD_CLIENT_ID), { body });
  logger.info('Registered /ask, /timezone, /settings, /memory, /server-memory, and /summary');
}

main().catch((err) => {
  logger.fatal({ err }, 'Failed to register Discord commands');
  process.exit(1);
});
