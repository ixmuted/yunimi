import { estimateTokenCostUsd, MODELS, type ModelId } from '../../config/models.config.js';
import { getUtcDateKey, getUtcMonthKey } from '../../shared/date.helpers.js';
import { BudgetExceededError } from '../../shared/errors.js';
import { logger } from '../../shared/logger.js';
import type { LlmUsage } from '../ports/llm.port.js';
import type { IQuotaRepository, IUsageFlusher } from '../ports/storage.port.js';

export interface RecordUsageParams {
  model: ModelId;
  userId: string;
  guildId: string | null;
  usage: LlmUsage;
  decisionTokens?: number;
}

export class BudgetGuardService {
  private monthKey: string = getUtcMonthKey();
  private monthlySpendUsd = 0;

  constructor(
    private readonly usageFlusher: IUsageFlusher,
    private readonly quotaRepo: IQuotaRepository,
    private readonly monthlyBudgetUsd: number,
  ) {}

  async hydrate(): Promise<void> {
    this.monthKey = getUtcMonthKey();
    try {
      this.monthlySpendUsd = await this.quotaRepo.getMonthlySpendUsd(this.monthKey);
    } catch (err) {
      logger.warn({ err }, 'Failed to hydrate monthly spend; starting from 0');
    }
  }

  private rolloverIfNeeded(): void {
    const current = getUtcMonthKey();
    if (current !== this.monthKey) {
      this.monthKey = current;
      this.monthlySpendUsd = 0;
    }
  }

  isTripped(): boolean {
    this.rolloverIfNeeded();
    return this.monthlyBudgetUsd > 0 && this.monthlySpendUsd >= this.monthlyBudgetUsd;
  }

  assertWithinBudget(): void {
    if (this.isTripped()) {
      throw new BudgetExceededError(
        `Monthly API budget ($${this.monthlyBudgetUsd.toFixed(2)}) reached.`,
      );
    }
  }

  recordUsage(params: RecordUsageParams): number {
    this.rolloverIfNeeded();
    const decisionTokens = params.decisionTokens ?? 0;

    const primaryCost = estimateTokenCostUsd(params.model, params.usage);
    const decisionCost =
      decisionTokens > 0
        ? estimateTokenCostUsd(MODELS.DECISION, { inputTokens: decisionTokens })
        : 0;
    const totalCostUsd = primaryCost + decisionCost;

    this.monthlySpendUsd += totalCostUsd;

    const date = getUtcDateKey();
    const tokenFields = {
      inputTokens: params.usage.inputTokens,
      cachedTokens: params.usage.cachedTokens,
      thoughtTokens: params.usage.thoughtTokens,
      outputTokens: params.usage.outputTokens,
      decisionTokens,
      estimatedCostUsd: totalCostUsd,
    };

    this.usageFlusher.enqueue({
      date,
      scopeType: 'user',
      scopeId: params.userId,
      ...tokenFields,
    });

    if (params.guildId) {
      this.usageFlusher.enqueue({
        date,
        scopeType: 'guild',
        scopeId: params.guildId,
        ...tokenFields,
      });
    }

    this.usageFlusher.enqueue({
      date,
      scopeType: 'global',
      scopeId: 'global',
      ...tokenFields,
    });

    if (this.isTripped()) {
      logger.error(
        {
          monthKey: this.monthKey,
          monthlySpendUsd: Number(this.monthlySpendUsd.toFixed(6)),
          monthlyBudgetUsd: this.monthlyBudgetUsd,
        },
        'Monthly budget guard tripped',
      );
    }

    return totalCostUsd;
  }

  getStatus(): { monthKey: string; spentUsd: number; monthlyBudgetUsd: number; tripped: boolean } {
    this.rolloverIfNeeded();
    return {
      monthKey: this.monthKey,
      spentUsd: this.monthlySpendUsd,
      monthlyBudgetUsd: this.monthlyBudgetUsd,
      tripped: this.isTripped(),
    };
  }
}
