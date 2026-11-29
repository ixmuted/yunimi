import { GeminiDecisionsAdapter } from '../src/adapters/gemini/decisions.adapter.js';
import { getGeminiClient } from '../src/adapters/gemini/gemini.client.js';
import { GeminiInteractionsAdapter } from '../src/adapters/gemini/interactions.adapter.js';
import { MongoConnection } from '../src/adapters/mongo/mongo.connection.js';
import { loadEnv } from '../src/config/env.schema.js';
import { MODELS } from '../src/config/models.config.js';
import { GEMINI_SAFETY_SETTINGS } from '../src/config/safety.config.js';
import { logger } from '../src/shared/logger.js';

async function main(): Promise<void> {
  const env = loadEnv();
  const client = getGeminiClient(env);

  // 1. Verify MongoDB
  const mongo = new MongoConnection(env.MONGO_URI, env.MONGO_DB_NAME);
  await mongo.connect();
  const mongoOk = await mongo.ping();
  logger.info({ mongoOk }, 'Smoke check: MongoDB');

  // 2. Verify Decision 1 (casual banter should NOT be flagged)
  const decisions = new GeminiDecisionsAdapter(client);
  const triage = await decisions.triage({
    userMessage: 'bro your code is lowkey trash lol, fix this bug',
    hasMedia: false,
    hasUrls: false,
    hasForwardedContent: false,
    guildId: env.OWNER_GUILD_ID,
    isOwnerGuild: true,
  });
  logger.info({ triage }, 'Smoke check: Decision 1');

  // 3. Verify Hydrogen + safety_settings
  const interactions = new GeminiInteractionsAdapter(client);
  const reply = await interactions.createInteraction({
    model: MODELS.PRIMARY,
    systemInstruction: 'Reply in 1 short sentence.',
    input: [{ role: 'user', parts: [{ type: 'text', text: 'Say hi as Yunimi.' }] }],
    thinkingLevel: 'low',
    safetySettings: GEMINI_SAFETY_SETTINGS,
  });
  logger.info(
    { interactionId: reply.interactionId, text: reply.text, usage: reply.usage },
    'Smoke check: Gemini 4 Hydrogen',
  );

  await mongo.disconnect();
}

main().catch((err) => {
  logger.fatal({ err }, 'Smoke test failed');
  process.exit(1);
});
