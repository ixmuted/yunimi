export const MODELS = {
  PRIMARY: 'gemini-4-hydrogen',
  FLASH_LITE: 'gemini-3.5-flash-lite',
  GEMMA_31B: 'gemma-4-31b-it',
  GEMMA_26B: 'gemma-4-26b-a4b-it',
  DECISION: 'gemini-decision-1',
  EMBEDDING: 'gemini-embedding-2',
} as const;

export type ModelId = (typeof MODELS)[keyof typeof MODELS];
export type ChatModelId =
  | typeof MODELS.PRIMARY
  | typeof MODELS.FLASH_LITE
  | typeof MODELS.GEMMA_31B
  | typeof MODELS.GEMMA_26B;

/** Temporarily disabled for normal chat; still available for Gemini-required features (e.g. SummaryService). */
export const DISABLED_CHAT_MODELS: ReadonlySet<ModelId> = new Set<ModelId>([
  MODELS.PRIMARY,
  MODELS.FLASH_LITE,
]);

export const DEFAULT_CHAT_FALLBACK_CHAIN: readonly ChatModelId[] = [
  MODELS.GEMMA_31B,
  MODELS.GEMMA_26B,
] as const;

/** Fallback chain for features that require Gemini-only capabilities (url_context, Files API, etc.). */
export const GEMINI_REQUIRED_FALLBACK_CHAIN: readonly ChatModelId[] = [
  MODELS.PRIMARY,
  MODELS.FLASH_LITE,
] as const;

export type ThinkingLevel = 'low' | 'medium' | 'high' | 'xhigh';

export const THINKING_LEVELS: readonly ThinkingLevel[] = [
  'low',
  'medium',
  'high',
  'xhigh',
] as const;

/** Everything runs on low thinking (translated to 'minimal' for Gemma 4 models). */
export const FORCED_THINKING_LEVEL: ThinkingLevel = 'low';

export function isGemmaModel(model: string): boolean {
  return model.startsWith('gemma-');
}

export function resolveWireThinkingLevel(
  model: string,
  requested: ThinkingLevel = FORCED_THINKING_LEVEL,
): 'minimal' | ThinkingLevel {
  if (isGemmaModel(model)) {
    return requested === 'high' || requested === 'xhigh' ? 'high' : 'minimal';
  }
  return requested;
}

export interface ModelPricingRate {
  readonly inputPer1M: number;
  readonly cachedInputPer1M: number;
  readonly outputPer1M: number;
}

export const MODEL_PRICING: Readonly<Record<ModelId, ModelPricingRate>> = {
  [MODELS.PRIMARY]: {
    inputPer1M: 1.5,
    cachedInputPer1M: 0.075,
    outputPer1M: 7.5,
  },
  [MODELS.FLASH_LITE]: {
    inputPer1M: 0.3,
    cachedInputPer1M: 0.03,
    outputPer1M: 2.5,
  },
  [MODELS.GEMMA_31B]: {
    inputPer1M: 0,
    cachedInputPer1M: 0,
    outputPer1M: 0,
  },
  [MODELS.GEMMA_26B]: {
    inputPer1M: 0,
    cachedInputPer1M: 0,
    outputPer1M: 0,
  },
  [MODELS.DECISION]: {
    inputPer1M: 0.1,
    cachedInputPer1M: 0,
    outputPer1M: 0,
  },
  [MODELS.EMBEDDING]: {
    inputPer1M: 0,
    cachedInputPer1M: 0,
    outputPer1M: 0,
  },
} as const;

export const MAX_OUTPUT_TOKENS = 8192 as const;
export const IMPLICIT_CACHE_MIN_TOKENS = 4096 as const;

export function estimateTokenCostUsd(
  model: ModelId,
  tokens: {
    inputTokens: number;
    cachedTokens?: number;
    thoughtTokens?: number;
    outputTokens?: number;
  },
): number {
  const pricing = MODEL_PRICING[model];
  const cached = Math.min(tokens.cachedTokens ?? 0, tokens.inputTokens);
  const uncachedInput = Math.max(0, tokens.inputTokens - cached);
  const output = (tokens.outputTokens ?? 0) + (tokens.thoughtTokens ?? 0);

  return (
    (uncachedInput / 1_000_000) * pricing.inputPer1M +
    (cached / 1_000_000) * pricing.cachedInputPer1M +
    (output / 1_000_000) * pricing.outputPer1M
  );
}
