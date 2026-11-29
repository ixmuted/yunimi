import { FORCED_THINKING_LEVEL } from '../../config/models.config.js';
import { logger } from '../../shared/logger.js';
import type { IDecisionPort, TriageInput, TriageResult } from '../ports/decision.port.js';

export class TriageService {
  constructor(private readonly decisionPort: IDecisionPort) {}

  async evaluate(input: TriageInput): Promise<TriageResult> {
    try {
      const res = await this.decisionPort.triage(input);
      return {
        ...res,
        thinkingLevel: FORCED_THINKING_LEVEL,
      };
    } catch (err) {
      logger.warn({ err }, 'Decision 1 triage failed; falling back to safe fail-open defaults');
      return {
        isSevereViolation: false,
        isPromptInjection: false,
        thinkingLevel: FORCED_THINKING_LEVEL,
        needsUrlContext: input.hasUrls,
        needsGoogleSearch: false,
        memoryWorthy: false,
        needsMemoryPrefetch: true,
        routedToolPacks: [],
        decisionDegraded: true,
        decisionTokens: 0,
      };
    }
  }
}
