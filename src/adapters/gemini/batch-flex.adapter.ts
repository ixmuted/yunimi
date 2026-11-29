import type { GoogleGenAI } from '@google/genai';
import { MAX_OUTPUT_TOKENS, MODELS } from '../../config/models.config.js';
import { GEMINI_SAFETY_SETTINGS } from '../../config/safety.config.js';
import type {
  BatchJobHandle,
  BatchJobState,
  BatchRequestItem,
  FlexJobHandle,
  FlexJobRequest,
  IBatchPort,
} from '../../core/ports/batch.port.js';
import { logger } from '../../shared/logger.js';
import { GeminiRetryCircuit } from './retry-circuit.js';

interface RawBatchesClient {
  create(params: Record<string, unknown>): Promise<Record<string, unknown>>;
  get(params: { name: string }): Promise<Record<string, unknown>>;
}

interface RawInteractionsClient {
  create(params: Record<string, unknown>): Promise<Record<string, unknown>>;
}

/**
 * Stage 4 async cost-optimized execution:
 * - Batch API (`batchGenerateContent` via `batches.create`, 50% off, 24h)
 * - Flex Inference (`background: true`, `service_tier: 'flex'` on Interactions API, 50% off, 1-15m)
 */
export class GeminiBatchFlexAdapter implements IBatchPort {
  private readonly batches: RawBatchesClient;
  private readonly interactions: RawInteractionsClient;
  private readonly circuit: GeminiRetryCircuit;

  constructor(client: GoogleGenAI, circuit?: GeminiRetryCircuit) {
    const anyClient = client as unknown as {
      batches: RawBatchesClient;
      interactions: RawInteractionsClient;
    };
    this.batches = anyClient.batches;
    this.interactions = anyClient.interactions;
    this.circuit = circuit ?? new GeminiRetryCircuit({ name: 'gemini-batch-flex', maxRetries: 2 });
  }

  async submitBatch(
    displayName: string,
    items: BatchRequestItem[],
  ): Promise<BatchJobHandle> {
    const inlinedRequests = items.map((item) => ({
      metadata: { customId: item.customId },
      request: {
        contents: [{ role: 'user', parts: [{ text: item.prompt }] }],
        systemInstruction: item.systemInstruction
          ? { parts: [{ text: item.systemInstruction }] }
          : undefined,
        generationConfig: {
          maxOutputTokens: MAX_OUTPUT_TOKENS,
          thinkingConfig: {
            thinkingLevel: item.thinkingLevel ?? 'low',
          },
        },
      },
    }));

    const raw = await this.circuit.execute(() =>
      this.batches.create({
        model: MODELS.PRIMARY,
        src: inlinedRequests,
        config: { displayName },
      }),
    );

    const handle: BatchJobHandle = {
      jobName: String(raw['name'] ?? displayName),
      state: (raw['state'] as BatchJobState) ?? 'JOB_STATE_PENDING',
      createdAt: new Date(),
    };
    logger.info({ jobName: handle.jobName, count: items.length }, 'Submitted Gemini Batch job');
    return handle;
  }

  async getBatchStatus(jobName: string): Promise<BatchJobHandle> {
    const raw = await this.circuit.execute(() => this.batches.get({ name: jobName }));
    const dest = raw['dest'] as Record<string, unknown> | undefined;
    return {
      jobName: String(raw['name'] ?? jobName),
      state: (raw['state'] as BatchJobState) ?? 'JOB_STATE_PENDING',
      createdAt: raw['createTime'] ? new Date(String(raw['createTime'])) : new Date(),
      completedAt: raw['endTime'] ? new Date(String(raw['endTime'])) : undefined,
      outputUri: typeof dest?.['fileName'] === 'string' ? dest['fileName'] : undefined,
      errorMessage:
        raw['error'] && typeof raw['error'] === 'object'
          ? String((raw['error'] as Record<string, unknown>)['message'] ?? '')
          : undefined,
    };
  }

  async submitFlexInteraction(request: FlexJobRequest): Promise<FlexJobHandle> {
    const raw = await this.circuit.execute(() =>
      this.interactions.create({
        model: MODELS.PRIMARY,
        system_instruction: request.systemInstruction,
        input: request.prompt,
        background: request.background ?? true,
        service_tier: 'flex',
        safety_settings: GEMINI_SAFETY_SETTINGS,
        generation_config: {
          thinking_level: request.thinkingLevel,
          max_output_tokens: MAX_OUTPUT_TOKENS,
        },
        metadata: request.webhookMetadata,
      }),
    );

    const handle: FlexJobHandle = {
      interactionId: String(raw['id'] ?? ''),
      status: String(raw['status'] ?? 'pending'),
    };
    logger.info({ interactionId: handle.interactionId }, 'Submitted Gemini Flex background job');
    return handle;
  }
}
