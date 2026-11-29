export type SafetyCategory =
  | 'harassment'
  | 'hate_speech'
  | 'sexually_explicit'
  | 'dangerous_content'
  | 'jailbreak';

export type SafetyThreshold =
  | 'block_none'
  | 'block_only_high'
  | 'block_medium_and_above'
  | 'block_low_and_above';

export interface SafetySetting {
  readonly category: SafetyCategory;
  readonly threshold: SafetyThreshold;
}

export const GEMINI_SAFETY_SETTINGS: readonly SafetySetting[] = [
  { category: 'harassment', threshold: 'block_only_high' },
  { category: 'hate_speech', threshold: 'block_medium_and_above' },
  { category: 'sexually_explicit', threshold: 'block_medium_and_above' },
  { category: 'dangerous_content', threshold: 'block_medium_and_above' },
  { category: 'jailbreak', threshold: 'block_medium_and_above' },
] as const;

export const SAFETY_ERROR_CODES: ReadonlySet<string> = new Set([
  'safety',
  'jailbreak',
  'prohibited_content',
  'blocklist',
  'recitation',
]);
