import { logger } from '../../shared/logger.js';
import type { IDecisionPort, TriageInput, TriageResult } from '../ports/decision.port.js';

export class TriageService {
  constructor(private readonly decisionPort: IDecisionPort) {}

  async evaluate(input: TriageInput): Promise<TriageResult> {
    try {
      return await this.decisionPort.triage(input);
    } catch (err) {
      logger.warn({ err }, 'Decision 1 triage failed; falling back to safe defaults');
      return {
        isSevereViolation: false,
        isPromptInjection: false,
        thinkingLevel: 'low',
        needsUrlContext: input.hasUrls,
        needsGoogleSearch: false,
        decisionTokens: 0,
      };
    }
  }
}
