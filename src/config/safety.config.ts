export type SafetyCategory =
  | 'harassment'
  | 'hate_speech'
  | 'sexually_explicit'
  | 'dangerous_content'
  | 'jailbreak';

export type SafetyThreshold =
  | 'off'
  | 'block_only_high'
  | 'block_medium_and_above'
  | 'block_low_and_above';

export interface SafetySetting {
  readonly type: SafetyCategory;
  readonly threshold: SafetyThreshold;
}

export const GEMINI_SAFETY_SETTINGS: readonly SafetySetting[] = [
  { type: 'harassment', threshold: 'block_only_high' },
  { type: 'hate_speech', threshold: 'block_medium_and_above' },
  { type: 'sexually_explicit', threshold: 'block_medium_and_above' },
  { type: 'dangerous_content', threshold: 'block_medium_and_above' },
  { type: 'jailbreak', threshold: 'block_medium_and_above' },
] as const;

export const SAFETY_ERROR_CODES: ReadonlySet<string> = new Set([
  'safety',
  'jailbreak',
  'prohibited_content',
  'blocklist',
  'recitation',
  'spii',
]);
