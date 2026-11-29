export const MODELS = {
  PRIMARY: 'gemini-4-hydrogen',
  DECISION: 'gemini-decision-1',
  EMBEDDING: 'gemini-embedding-2',
} as const;

export type ModelId = (typeof MODELS)[keyof typeof MODELS];

export type ThinkingLevel = 'low' | 'medium' | 'high' | 'xhigh';

export const THINKING_LEVELS: readonly ThinkingLevel[] = [
  'low',
  'medium',
  'high',
  'xhigh',
] as const;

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

export const MAX_OUTPUT_TOKENS = 65536 as const;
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
