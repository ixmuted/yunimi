import type { ThinkingLevel } from '../../config/models.config.js';

export interface TriageInput {
  userMessage: string;
  hasMedia: boolean;
  hasUrls: boolean;
  hasForwardedContent: boolean;
  guildId: string | null;
  isOwnerGuild: boolean;
  recentContextSummary?: string;
}

export interface TriageResult {
  isSevereViolation: boolean;
  isPromptInjection: boolean;
  thinkingLevel: ThinkingLevel;
  needsUrlContext: boolean;
  needsGoogleSearch: boolean;
  memoryWorthy: boolean;
  decisionTokens: number;
  reason?: string;
}

export interface IDecisionPort {
  triage(input: TriageInput): Promise<TriageResult>;
}
