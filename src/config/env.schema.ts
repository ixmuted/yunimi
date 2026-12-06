import { z } from 'zod';

const optionalNonEmptyString = z
  .string()
  .optional()
  .transform((value) => {
    if (value === undefined) return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  });

const booleanEnv = (defaultValue: boolean) =>
  z
    .union([z.boolean(), z.string()])
    .optional()
    .transform((value) => {
      if (value === undefined) return defaultValue;
      if (typeof value === 'boolean') return value;
      const normalized = value.trim().toLowerCase();
      if (['true', '1', 'yes', 'on'].includes(normalized)) return true;
      if (['false', '0', 'no', 'off', ''].includes(normalized)) return false;
      return defaultValue;
    });

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'production', 'test']).default('production'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    DISCORD_TOKEN: z.string().trim().min(1, 'DISCORD_TOKEN is required'),
    DISCORD_CLIENT_ID: z.string().trim().min(1, 'DISCORD_CLIENT_ID is required'),
    /** Single key (backwards-compatible) or merged with GEMINI_API_KEYS. */
    GEMINI_API_KEY: optionalNonEmptyString,
    /** Comma-separated pool of Gemini API keys for 3-tier automatic failover. */
    GEMINI_API_KEYS: optionalNonEmptyString,
    /** Optional Groq API key(s) for Fast Mode (falls back to Gemma 4 if unset or rate-limited). */
    GROQ_API_KEY: optionalNonEmptyString,
    GROQ_API_KEYS: optionalNonEmptyString,
    GROQ_FAST_MODELS: z
      .string()
      .default('openai/gpt-oss-20b,openai/gpt-oss-120b,qwen/qwen3.8-27b,allam-2-7b')
      .transform((v) =>
        v
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    MONGO_URI: z.string().trim().min(1, 'MONGO_URI is required'),
    MONGO_DB_NAME: z.string().trim().min(1).default('yunimi'),
    /** Single guild ID or comma-separated list of Owner Server guild IDs. */
    OWNER_GUILD_ID: z.string().trim().min(1, 'OWNER_GUILD_ID is required'),
    /** Optional single user ID or comma-separated list of Owner Discord user IDs. */
    OWNER_USER_ID: optionalNonEmptyString,
    /** Optional RSA-2048 private key (PEM or base64 PEM) for encrypting per-user API keys at rest. */
    API_KEY_RSA_PRIVATE_KEY: optionalNonEmptyString,
    GEMINI_WEBHOOK_SECRET: optionalNonEmptyString,
    GIPHY_API_KEY: optionalNonEmptyString,
    ENABLE_GOOGLE_SEARCH: booleanEnv(false),
    ENABLE_FILE_SEARCH: booleanEnv(false),
    FILE_SEARCH_STORE_NAME: optionalNonEmptyString,
    PRIMARY_CHAT_MODEL: z
      .enum([
        'gemini-4-hydrogen',
        'gemini-3.5-flash-lite',
        'gemma-4-31b-it',
        'gemma-4-26b-a4b-it',
      ])
      .default('gemma-4-31b-it'),
    CHAT_FALLBACK_MODELS: z
      .string()
      .default('gemma-4-26b-a4b-it')
      .transform((v) =>
        v
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    ENABLE_MEMORY: booleanEnv(true),
    AUTO_RUN_MIGRATIONS: booleanEnv(true),
    MEMORY_EXTRACTOR_MODE: z.enum(['gemma', 'batch']).default('gemma'),
    GEMMA_EXTRACT_MODEL: z.string().trim().min(1).default('gemma-4-26b-a4b-it'),
    GEMMA_CONSOLIDATE_MODEL: z.string().trim().min(1).default('gemma-4-31b-it'),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    MONTHLY_BUDGET_USD: z.coerce.number().nonnegative().default(10),
  })
  .superRefine((val, ctx) => {
    const keys = parseGeminiApiKeys(val);
    if (keys.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['GEMINI_API_KEY'],
        message: 'At least one API key must be provided via GEMINI_API_KEYS or GEMINI_API_KEY',
      });
    }
    if (parseOwnerGuildIds(val.OWNER_GUILD_ID).size === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['OWNER_GUILD_ID'],
        message: 'OWNER_GUILD_ID must contain at least one valid guild ID',
      });
    }
  });

export type Env = z.infer<typeof envSchema>;

/** Parses one or more comma/whitespace-separated Owner Server guild IDs into a ReadonlySet. */
export function parseOwnerGuildIds(raw: string | ReadonlySet<string>): ReadonlySet<string> {
  if (raw instanceof Set) return raw;
  const set = new Set<string>();
  for (const part of String(raw).split(/[\s,;]+/)) {
    const trimmed = part.trim();
    if (trimmed) set.add(trimmed);
  }
  return set;
}

/** Parses zero or more comma/whitespace-separated Owner Discord user IDs into a ReadonlySet. */
export function parseOwnerUserIds(
  raw?: string | ReadonlySet<string>,
): ReadonlySet<string> {
  if (!raw) return new Set();
  return parseOwnerGuildIds(raw);
}

/** Parses and deduplicates Gemini API keys from GEMINI_API_KEYS + GEMINI_API_KEY. */
export function parseGeminiApiKeys(
  env: Pick<Partial<Env>, 'GEMINI_API_KEY' | 'GEMINI_API_KEYS'>,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];

  const pushKey = (raw: string | undefined): void => {
    if (!raw) return;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };

  if (env.GEMINI_API_KEYS) {
    for (const part of env.GEMINI_API_KEYS.split(/[\n,;]+/)) {
      pushKey(part);
    }
  }
  pushKey(env.GEMINI_API_KEY);
  return out;
}

/** Parses and deduplicates Groq API keys from GROQ_API_KEYS + GROQ_API_KEY. */
export function parseGroqApiKeys(
  env: Pick<Partial<Env>, 'GROQ_API_KEY' | 'GROQ_API_KEYS'>,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];

  const pushKey = (raw: string | undefined): void => {
    if (!raw) return;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };

  if (env.GROQ_API_KEYS) {
    for (const part of env.GROQ_API_KEYS.split(/[\n,;]+/)) {
      pushKey(part);
    }
  }
  pushKey(env.GROQ_API_KEY);
  return out;
}

export function loadEnv(
  source: Record<string, string | undefined> = process.env,
): Env {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    const formatted = result.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${formatted}`);
  }
  return result.data;
}
