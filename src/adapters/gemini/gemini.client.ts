import { GoogleGenAI } from '@google/genai';
import { parseGeminiApiKeys, type Env } from '../../config/env.schema.js';
import { logger } from '../../shared/logger.js';
import { GeminiKeyPool } from './key-pool.js';

let singletonPool: GeminiKeyPool | null = null;

export function getGeminiKeyPool(
  env: Pick<Partial<Env>, 'GEMINI_API_KEY' | 'GEMINI_API_KEYS'>,
): GeminiKeyPool {
  if (!singletonPool) {
    const apiKeys = parseGeminiApiKeys(env);
    singletonPool = new GeminiKeyPool({ apiKeys });
    logger.info(
      { keyCount: singletonPool.size, apiVersion: 'v1beta' },
      'Initialized 3-tier GeminiKeyPool',
    );
  }
  return singletonPool;
}

export function getGeminiClient(
  env: Pick<Partial<Env>, 'GEMINI_API_KEY' | 'GEMINI_API_KEYS'>,
): GoogleGenAI {
  return getGeminiKeyPool(env).getPrimaryClient();
}

export function resetGeminiClient(): void {
  singletonPool = null;
}
