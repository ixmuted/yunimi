import type { ThinkingLevel } from '../../config/models.config.js';

export interface TriageInput {
  userMessage: string;
  hasMedia: boolean;
  hasUrls: boolean;
  hasForwardedContent: boolean;
  forwardedContent?: string;
  replyContent?: string;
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
  /** Whether answering this turn benefits from injecting L1/L2 memory recall facts. */
  needsMemoryPrefetch?: boolean;
  /** Capability pack names predicted as needed by Gemini Decision 1 (loaded eagerly; others deferred). */
  routedToolPacks?: readonly string[];
  /** True if Decision 1 was unavailable/errored so downstream layers fail open safely. */
  decisionDegraded?: boolean;
  decisionTokens: number;
  reason?: string;
}

export interface IDecisionPort {
  triage(input: TriageInput): Promise<TriageResult>;
}
