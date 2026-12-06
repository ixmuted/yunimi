import type { GoogleGenAI } from '@google/genai';
import {
  DEFAULT_CHAT_FALLBACK_CHAIN,
  DISABLED_CHAT_MODELS,
  MODELS,
  isGemmaModel,
  type ChatModelId,
  type ModelId,
} from '../../config/models.config.js';
import type {
  ILlmPort,
  LlmCitation,
  LlmCreateParams,
  LlmInteractionResult,
  LlmStreamEvent,
  LlmToolCall,
  LlmUsage,
} from '../../core/ports/llm.port.js';
import { logger } from '../../shared/logger.js';
import {
  GemmaStreamThoughtFilter,
  buildModelAwareInteractionPayload,
  classifyGeminiError,
  extractCitations,
  extractUsage,
  getRawInteractions,
  safeParseToolArgs,
  sanitizeToolParameters,
  serializeSystemInputStep,
  shouldFallbackToNextModel,
  stripGemmaGhostThoughts,
  type PendingToolStep,
} from './interactions.serializer.js';
import { GeminiKeyPool, GeminiPoolExhaustedError } from './key-pool.js';

export {
  GemmaStreamThoughtFilter,
  buildModelAwareInteractionPayload,
  sanitizeToolParameters,
  serializeSystemInputStep,
  shouldFallbackToNextModel,
  stripGemmaGhostThoughts,
};

export class GeminiInteractionsAdapter implements ILlmPort {
  private readonly pool: GeminiKeyPool;
  private readonly fallbackChain: readonly ChatModelId[];

  constructor(
    clientOrPool: GoogleGenAI | GeminiKeyPool,
    fallbackChain: readonly ChatModelId[] = DEFAULT_CHAT_FALLBACK_CHAIN,
  ) {
    this.pool =
      clientOrPool instanceof GeminiKeyPool
        ? clientOrPool
        : new GeminiKeyPool({
            apiKeys: ['injected-single-client'],
            clientFactory: () => clientOrPool,
          });
    this.fallbackChain =
      fallbackChain.length > 0 ? fallbackChain : DEFAULT_CHAT_FALLBACK_CHAIN;
  }

  private resolveModelOrder(
    requested?: ModelId,
    overrideChain?: readonly ModelId[],
  ): ModelId[] {
    if (overrideChain && overrideChain.length > 0) {
      const order: ModelId[] = [];
      if (requested && overrideChain.includes(requested)) {
        order.push(requested);
      } else if (requested) {
        order.push(requested);
      }
      for (const m of overrideChain) {
        if (!order.includes(m)) order.push(m);
      }
      return order;
    }

    const baseChain = this.fallbackChain;
    const order: ModelId[] = [];
    if (
      requested &&
      (baseChain.includes(requested as ChatModelId) || !DISABLED_CHAT_MODELS.has(requested))
    ) {
      order.push(requested);
    }
    for (const fb of baseChain) {
      if (!order.includes(fb)) order.push(fb);
    }
    return order.length > 0 ? order : [MODELS.GEMMA_31B];
  }

  async createInteraction(params: LlmCreateParams): Promise<LlmInteractionResult> {
    const models = this.resolveModelOrder(params.model, params.fallbackChain);
    const activePool = params.customApiKey?.trim()
      ? new GeminiKeyPool({ apiKeys: [params.customApiKey.trim()] })
      : this.pool;
    let lastError: unknown;

    const keyOrder = activePool.getCandidateKeyIndices();
    for (let k = 0; k < keyOrder.length; k++) {
      const keyIndex = keyOrder[k]!;
      const isKeyFallback = k > 0;

      for (let i = 0; i < models.length; i++) {
        if (!activePool.isKeyAvailable(keyIndex)) break;
        const targetModel = models[i]!;
        const isModelFallback = i > 0;
        const lease = activePool.acquireForKey(keyIndex, targetModel);
        if (!lease) continue;
        const payload = buildModelAwareInteractionPayload(params, targetModel, false, {
          stateless: (isModelFallback || isKeyFallback) && Boolean(params.previousInteractionId),
        });

        try {
          const raw = (await getRawInteractions(lease.client).create(payload)) as Record<
            string,
            unknown
          >;
          activePool.reportSuccess(lease);

          const interactionId = String(raw['id'] ?? '');
          const steps = Array.isArray(raw['steps']) ? raw['steps'] : [];
          const toolCalls: LlmToolCall[] = [];
          const citations: LlmCitation[] = [];
          const seenUrls = new Set<string>();
          let text = '';

          extractCitations(raw, seenUrls, citations);

          for (const rawStep of steps) {
            if (!rawStep || typeof rawStep !== 'object') continue;
            const step = rawStep as Record<string, unknown>;
            extractCitations(step, seenUrls, citations);

            if (step['type'] === 'model_output' || step['type'] === 'text') {
              if (typeof step['text'] === 'string') text += step['text'];
              else if (typeof step['content'] === 'string') text += step['content'];
              else if (Array.isArray(step['content'])) {
                for (const part of step['content']) {
                  if (!part || typeof part !== 'object') continue;
                  const p = part as Record<string, unknown>;
                  extractCitations(p, seenUrls, citations);
                  if (p['type'] === 'text' && typeof p['text'] === 'string') {
                    text += p['text'];
                  }
                }
              }
            } else if (step['type'] === 'function_call') {
              toolCalls.push({
                id: String(step['id'] ?? step['call_id'] ?? ''),
                name: String(step['name'] ?? ''),
                args: safeParseToolArgs(step['arguments']),
              });
            }
          }

          if (isGemmaModel(targetModel)) {
            text = stripGemmaGhostThoughts(text);
          }

          const usage = extractUsage(raw['usage']);
          logger.info(
            {
              model: targetModel,
              key: lease.keyLabel,
              fallbackUsed: isModelFallback || isKeyFallback,
              interactionId,
              inputTokens: usage.inputTokens,
              total_cached_tokens: usage.cachedTokens,
              outputTokens: usage.outputTokens,
            },
            'Gemini/Gemma interaction completed',
          );

          return { interactionId, modelUsed: targetModel, text, toolCalls, citations, usage };
        } catch (err) {
          const classified = classifyGeminiError(err);
          const poolAction = activePool.reportFailure(lease, classified);
          lastError = classified;

          if (!poolAction.shouldFailover) {
            throw classified;
          }
          logger.warn(
            {
              model: targetModel,
              key: lease.keyLabel,
              tier: poolAction.tier,
              reason: poolAction.reason,
            },
            'Key failed on interaction; rotating key/model',
          );
          if (poolAction.tier === 3) {
            break;
          }
        }
      }
    }

    throw (
      lastError ??
      new GeminiPoolExhaustedError({
        attemptedModels: models,
        earliestRetryAt: null,
        now: Date.now(),
        lastReason: 'all_keys_and_models_exhausted',
      })
    );
  }

  async *streamInteraction(params: LlmCreateParams): AsyncIterable<LlmStreamEvent> {
    const models = this.resolveModelOrder(params.model, params.fallbackChain);
    const activePool = params.customApiKey?.trim()
      ? new GeminiKeyPool({ apiKeys: [params.customApiKey.trim()] })
      : this.pool;
    let lastError: unknown;

    const keyOrder = activePool.getCandidateKeyIndices();
    for (let k = 0; k < keyOrder.length; k++) {
      const keyIndex = keyOrder[k]!;
      const isKeyFallback = k > 0;

      for (let i = 0; i < models.length; i++) {
        if (!activePool.isKeyAvailable(keyIndex)) break;
        const targetModel = models[i]!;
        const isModelFallback = i > 0;
        const lease = activePool.acquireForKey(keyIndex, targetModel);
        if (!lease) continue;
        const payload = buildModelAwareInteractionPayload(params, targetModel, true, {
          stateless: (isModelFallback || isKeyFallback) && Boolean(params.previousInteractionId),
        });

        let stream: AsyncIterable<unknown>;
        try {
          stream = (await getRawInteractions(lease.client).create(
            payload,
          )) as AsyncIterable<unknown>;
        } catch (err) {
          const classified = classifyGeminiError(err);
          const poolAction = activePool.reportFailure(lease, classified);
          lastError = classified;
          if (!poolAction.shouldFailover) {
            throw classified;
          }
          logger.warn(
            {
              model: targetModel,
              key: lease.keyLabel,
              tier: poolAction.tier,
              reason: poolAction.reason,
            },
            'Stream open failed; rotating key/model',
          );
          if (poolAction.tier === 3) {
            break;
          }
          continue;
        }

        let emittedAnyText = false;
        let interactionId = '';
        let fullText = '';
        const gemmaThoughtFilter = isGemmaModel(targetModel)
          ? new GemmaStreamThoughtFilter()
          : null;
        let finalUsage: LlmUsage = {
          inputTokens: 0,
          cachedTokens: 0,
          thoughtTokens: 0,
          outputTokens: 0,
        };
        const pendingSteps = new Map<number, PendingToolStep>();
        const finalizedToolCalls: LlmToolCall[] = [];
        const emittedToolIds = new Set<string>();
        const citations: LlmCitation[] = [];
        const seenUrls = new Set<string>();

        try {
          for await (const rawEvent of stream) {
            if (params.signal?.aborted) break;
            if (!rawEvent || typeof rawEvent !== 'object') continue;

            const ev = rawEvent as Record<string, unknown>;
            const evType = String(ev['event_type'] ?? ev['type'] ?? '');
            const stepIdx = typeof ev['index'] === 'number' ? ev['index'] : 0;

            if (evType === 'error') {
              throw classifyGeminiError(ev['error'] ?? ev);
            }

            if (evType === 'interaction.created' || evType === 'interaction.start') {
              const inter = ev['interaction'] as Record<string, unknown> | undefined;
              if (inter && typeof inter['id'] === 'string') interactionId = inter['id'];
              continue;
            }

            if (evType === 'step.start' || evType === 'content.start') {
              const step = (ev['step'] ?? ev['content']) as Record<string, unknown> | undefined;
              if (!step) continue;
              extractCitations(step, seenUrls, citations);

              if (step['type'] === 'function_call') {
                pendingSteps.set(stepIdx, {
                  id: String(step['id'] ?? step['call_id'] ?? `call_${stepIdx}`),
                  name: String(step['name'] ?? ''),
                  argsBuffer: typeof step['arguments'] === 'string' ? step['arguments'] : '',
                  parsedArgs:
                    step['arguments'] && typeof step['arguments'] === 'object'
                      ? (step['arguments'] as Record<string, unknown>)
                      : undefined,
                  emitted: false,
                });
              }
              continue;
            }

            if (evType === 'step.delta' || evType === 'content.delta') {
              const delta = ev['delta'] as Record<string, unknown> | undefined;
              if (!delta) continue;
              extractCitations(delta, seenUrls, citations);

              if (delta['type'] === 'text' && typeof delta['text'] === 'string') {
                const cleanedDelta = gemmaThoughtFilter
                  ? gemmaThoughtFilter.push(delta['text'])
                  : delta['text'];
                if (cleanedDelta) {
                  emittedAnyText = true;
                  fullText += cleanedDelta;
                  yield { type: 'text_delta', text: cleanedDelta };
                }
              } else if (delta['type'] === 'thought' && typeof delta['thought'] === 'string') {
                yield { type: 'thought_delta', text: delta['thought'] };
              } else if (delta['type'] === 'function_call') {
                let entry = pendingSteps.get(stepIdx);
                if (!entry) {
                  entry = {
                    id: String(delta['id'] ?? delta['call_id'] ?? `call_${stepIdx}`),
                    name: String(delta['name'] ?? ''),
                    argsBuffer: '',
                    emitted: false,
                  };
                  pendingSteps.set(stepIdx, entry);
                }
                if (typeof delta['name'] === 'string' && delta['name']) entry.name = delta['name'];
                if (typeof delta['arguments_delta'] === 'string') {
                  entry.argsBuffer += delta['arguments_delta'];
                } else if (typeof delta['arguments'] === 'string') {
                  entry.argsBuffer += delta['arguments'];
                } else if (delta['arguments'] && typeof delta['arguments'] === 'object') {
                  entry.parsedArgs = delta['arguments'] as Record<string, unknown>;
                }
              }
              continue;
            }

            if (evType === 'step.stop' || evType === 'content.stop') {
              const entry = pendingSteps.get(stepIdx);
              if (entry && !entry.emitted && entry.name) {
                entry.emitted = true;
                emittedToolIds.add(entry.id);
                const call: LlmToolCall = {
                  id: entry.id,
                  name: entry.name,
                  args: entry.parsedArgs ?? safeParseToolArgs(entry.argsBuffer),
                };
                finalizedToolCalls.push(call);
                yield { type: 'tool_call', call };
              }
              continue;
            }

            if (evType === 'interaction.complete' || evType === 'interaction.completed') {
              const trailing = gemmaThoughtFilter ? gemmaThoughtFilter.flush() : '';
              if (trailing) {
                emittedAnyText = true;
                fullText += trailing;
                yield { type: 'text_delta', text: trailing };
              }
              const inter = (ev['interaction'] as Record<string, unknown> | undefined) ?? ev;
              if (typeof inter['id'] === 'string') interactionId = inter['id'];
              if (inter['usage']) finalUsage = extractUsage(inter['usage']);
              extractCitations(inter, seenUrls, citations);

              const steps = Array.isArray(inter['steps']) ? inter['steps'] : [];
              for (const rawStep of steps) {
                if (!rawStep || typeof rawStep !== 'object') continue;
                const s = rawStep as Record<string, unknown>;
                extractCitations(s, seenUrls, citations);
                if (s['type'] === 'function_call') {
                  const id = String(s['id'] ?? s['call_id'] ?? '');
                  if (id && !emittedToolIds.has(id)) {
                    emittedToolIds.add(id);
                    const call: LlmToolCall = {
                      id,
                      name: String(s['name'] ?? ''),
                      args: safeParseToolArgs(s['arguments']),
                    };
                    finalizedToolCalls.push(call);
                    yield { type: 'tool_call', call };
                  }
                }
              }
            }
          }

          for (const entry of pendingSteps.values()) {
            if (!entry.emitted && entry.name) {
              entry.emitted = true;
              const call: LlmToolCall = {
                id: entry.id,
                name: entry.name,
                args: entry.parsedArgs ?? safeParseToolArgs(entry.argsBuffer),
              };
              finalizedToolCalls.push(call);
              yield { type: 'tool_call', call };
            }
          }

          for (const cit of citations) {
            yield { type: 'citation', citation: cit };
          }

          activePool.reportSuccess(lease);
          logger.info(
            {
              model: targetModel,
              key: lease.keyLabel,
              fallbackUsed: isModelFallback || isKeyFallback,
              interactionId,
              inputTokens: finalUsage.inputTokens,
              total_cached_tokens: finalUsage.cachedTokens,
              outputTokens: finalUsage.outputTokens,
              toolCalls: finalizedToolCalls.length,
            },
            'Streamed interaction completed',
          );

          yield {
            type: 'completed',
            result: {
              interactionId,
              modelUsed: targetModel,
              text: isGemmaModel(targetModel) ? stripGemmaGhostThoughts(fullText) : fullText,
              toolCalls: finalizedToolCalls,
              citations,
              usage: finalUsage,
            },
          };
          return;
        } catch (err) {
          const classified = classifyGeminiError(err);
          const poolAction = activePool.reportFailure(lease, classified);
          lastError = classified;
          if (!emittedAnyText && poolAction.shouldFailover) {
            logger.warn(
              {
                model: targetModel,
                key: lease.keyLabel,
                tier: poolAction.tier,
                reason: poolAction.reason,
              },
              'Stream errored before output; rotating key/model',
            );
            continue;
          }
          throw classified;
        }
      }
    }

    throw (
      lastError ??
      new GeminiPoolExhaustedError({
        attemptedModels: models,
        earliestRetryAt: null,
        now: Date.now(),
        lastReason: 'all_keys_and_models_exhausted',
      })
    );
  }

  async deleteInteraction(interactionId: string): Promise<void> {
    try {
      await this.pool.executeSingleModel(MODELS.GEMMA_31B, (client) =>
        getRawInteractions(client).delete(interactionId),
      );
    } catch (err) {
      logger.warn({ err, interactionId }, 'Failed to delete Gemini interaction');
    }
  }
}
