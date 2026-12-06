import { MongoConnection } from '../adapters/mongo/mongo.connection.js';
import { MongoConversationRepository } from '../adapters/mongo/repositories/conversation.repo.js';
import { MongoEpisodicRepository } from '../adapters/mongo/repositories/episodic.repo.js';
import { MongoGuildMemoryRepository } from '../adapters/mongo/repositories/guild-memory.repo.js';
import { MongoGuildRepository } from '../adapters/mongo/repositories/guild.repo.js';
import { MongoIdempotencyRepository } from '../adapters/mongo/repositories/idempotency.repo.js';
import { MongoJobRepository } from '../adapters/mongo/repositories/job.repo.js';
import { MongoKnowledgeSearchAdapter } from '../adapters/mongo/repositories/knowledge.repo.js';
import { MongoMemoryRepository } from '../adapters/mongo/repositories/memory.repo.js';
import { MongoQuotaRepository } from '../adapters/mongo/repositories/quota.repo.js';
import { MongoReminderRepository } from '../adapters/mongo/repositories/reminder.repo.js';
import { MongoSocialGraphRepository } from '../adapters/mongo/repositories/social-graph.repo.js';
import { MongoUserRepository } from '../adapters/mongo/repositories/user.repo.js';
import { MongoUsageFlusher } from '../adapters/mongo/usage-flusher.js';
import type { ApiKeyCryptoService } from '../shared/api-key-crypto.js';

export interface AppRepositories {
  readonly conversationRepo: MongoConversationRepository;
  readonly userRepo: MongoUserRepository;
  readonly guildRepo: MongoGuildRepository;
  readonly quotaRepo: MongoQuotaRepository;
  readonly idempotencyRepo: MongoIdempotencyRepository;
  readonly jobRepo: MongoJobRepository;
  readonly reminderRepo: MongoReminderRepository;
  readonly memoryRepo: MongoMemoryRepository;
  readonly guildMemoryRepo: MongoGuildMemoryRepository;
  readonly socialGraphRepo: MongoSocialGraphRepository;
  readonly episodicRepo: MongoEpisodicRepository;
  readonly fileSearchAdapter: MongoKnowledgeSearchAdapter;
  readonly usageFlusher: MongoUsageFlusher;
}

/** Instantiates all MongoDB repositories and the batched usage flusher. */
export function createRepositories(
  mongo: MongoConnection,
  apiKeyCrypto?: ApiKeyCryptoService,
): AppRepositories {
  const quotaRepo = new MongoQuotaRepository(mongo);
  return {
    conversationRepo: new MongoConversationRepository(mongo),
    userRepo: new MongoUserRepository(mongo, apiKeyCrypto),
    guildRepo: new MongoGuildRepository(mongo),
    quotaRepo,
    idempotencyRepo: new MongoIdempotencyRepository(mongo),
    jobRepo: new MongoJobRepository(mongo),
    reminderRepo: new MongoReminderRepository(mongo),
    memoryRepo: new MongoMemoryRepository(mongo),
    guildMemoryRepo: new MongoGuildMemoryRepository(mongo),
    socialGraphRepo: new MongoSocialGraphRepository(mongo),
    episodicRepo: new MongoEpisodicRepository(mongo),
    fileSearchAdapter: new MongoKnowledgeSearchAdapter(mongo),
    usageFlusher: new MongoUsageFlusher(quotaRepo),
  };
}
