import { GoogleGenAI } from '@google/genai';
import type { Env } from '../../config/env.schema.js';
import { logger } from '../../shared/logger.js';

let singletonClient: GoogleGenAI | null = null;

export function getGeminiClient(env: Pick<Env, 'GEMINI_API_KEY'>): GoogleGenAI {
  if (!singletonClient) {
    singletonClient = new GoogleGenAI({
      apiKey: env.GEMINI_API_KEY,
      apiVersion: 'v1beta',
    });
    logger.info({ apiVersion: 'v1beta' }, 'Initialized singleton GoogleGenAI client');
  }
  return singletonClient;
}

export function resetGeminiClient(): void {
  singletonClient = null;
}
