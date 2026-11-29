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

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('production'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DISCORD_TOKEN: z.string().trim().min(1, 'DISCORD_TOKEN is required'),
  DISCORD_CLIENT_ID: z.string().trim().min(1, 'DISCORD_CLIENT_ID is required'),
  GEMINI_API_KEY: z.string().trim().min(1, 'GEMINI_API_KEY is required'),
  MONGO_URI: z.string().trim().min(1, 'MONGO_URI is required'),
  MONGO_DB_NAME: z.string().trim().min(1).default('yunimi'),
  OWNER_GUILD_ID: z.string().trim().min(1, 'OWNER_GUILD_ID is required'),
  GEMINI_WEBHOOK_SECRET: optionalNonEmptyString,
  ENABLE_GOOGLE_SEARCH: booleanEnv(false),
  ENABLE_FILE_SEARCH: booleanEnv(false),
  FILE_SEARCH_STORE_NAME: optionalNonEmptyString,
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
  MONTHLY_BUDGET_USD: z.coerce.number().nonnegative().default(10),
});

export type Env = z.infer<typeof envSchema>;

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
