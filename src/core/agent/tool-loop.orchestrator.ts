import { LIMITS } from '../../config/limits.config.js';
import {
  FORCED_THINKING_LEVEL,
  MAX_OUTPUT_TOKENS,
  MODELS,
  type ModelId,
} from '../../config/models.config.js';
import { getSafetySettings } from '../../config/safety.config.js';
import { toSafeUserError } from '../../shared/errors.js';
import { logger } from '../../shared/logger.js';
import type {
  ILlmPort,
  LlmCitation,
  LlmCreateParams,
  LlmToolCall,
  LlmTurnMessage,
  LlmUsage,
} from '../ports/llm.port.js';
import type { StreamReplyHandle } from '../ports/transport.port.js';
import type { ToolRegistry } from './tools/tool-registry.js';
import type {
  ToolExecutionContext,
  ToolSideEffectCollector,
} from './tools/tool.types.js';

export interface ToolLoopRunParams {
  model?: ModelId;
  systemInstruction: string;
  initialInput: LlmTurnMessage[];
  enableUrlContext: boolean;
  enableGoogleSearch: boolean;
  fileSearchStoreName?: string;
  streamHandle: StreamReplyHandle;
  toolContext: ToolExecutionContext;
  customApiKey?: string;
  signal?: AbortSignal;
}

export interface ToolLoopRunResult {
  finalText: string;
  modelUsed: ModelId;
  citations: LlmCitation[];
  totalUsage: LlmUsage;
  interactionIds: string[];
  toolCallsExecuted: number;
  memoryMutated: boolean;
  sideEffects: ToolSideEffectCollector;
}

/**
 * Shared tool-loop orchestrator powered by the Action-Multiplexed ToolRegistry:
 * - Always runs on low thinking (FORCED_THINKING_LEVEL = 'low', translated to 'minimal' on Gemma 4).
 * - Creates ONE frozen TurnToolSession per turn so ToolDeclaration[] stays byte-identical
 *   across all loop iterations (preserving Gemini prompt caching).
 * - Anti-Exfiltration: url_context and memory.search cannot chain in the same turn.
 */
export class ToolLoopOrchestrator {
  constructor(
    private readonly llm: ILlmPort,
    private readonly toolRegistry: ToolRegistry,
  ) {}

  async run(params: ToolLoopRunParams): Promise<ToolLoopRunResult> {
    const ctx = params.toolContext;
    ctx.urlContextActive = params.enableUrlContext;

    // Freeze visible declarations ONCE for the entire turn (byte-identical across loop steps)
    const session = this.toolRegistry.createTurnSession(ctx);

    let previousInteractionId: string | undefined;
    let currentInput: LlmTurnMessage[] = params.initialInput;
    const statelessHistory: LlmTurnMessage[] = [...params.initialInput];
    let accumulatedText = '';
    const citations: LlmCitation[] = [];
    const seenUrls = new Set<string>();
    const interactionIds: string[] = [];
    const totalUsage: LlmUsage = {
      inputTokens: 0,
      cachedTokens: 0,
      thoughtTokens: 0,
      outputTokens: 0,
    };
    let toolCallsExecuted = 0;
    let modelUsed: ModelId = params.model ?? MODELS.GEMMA_31B;

    const maxSteps = LIMITS.CONCURRENCY.MAX_TOOL_ITERATIONS;
    const maxTotalCalls = LIMITS.CONCURRENCY.MAX_TOOL_CALLS_PER_TURN;
    for (let step = 0; step <= maxSteps; step++) {
      const isFinalSynthesisStep = step === maxSteps || toolCallsExecuted >= maxTotalCalls;
      const createParams: LlmCreateParams = {
        model: params.model ?? MODELS.GEMMA_31B,
        systemInstruction: params.systemInstruction,
        input: currentInput,
        statelessFallbackInput: statelessHistory,
        previousInteractionId,
        tools: isFinalSynthesisStep ? [] : [...session.declarations],
        enableUrlContext: ctx.urlContextActive && !ctx.sideEffects.searchMemoryExecuted,
        enableGoogleSearch: params.enableGoogleSearch,
        allowGemmaSearch: Boolean(ctx.isOwnerGuild),
        fileSearchStoreName: params.fileSearchStoreName,
        thinkingLevel: FORCED_THINKING_LEVEL,
        maxOutputTokens: MAX_OUTPUT_TOKENS,
        safetySettings: getSafetySettings(ctx.isOwnerGuild),
        customApiKey: params.customApiKey,
        signal: params.signal,
      };

      const stepToolCalls: LlmToolCall[] = [];
      let stepInteractionId = '';
      let stepText = '';

      for await (const event of this.llm.streamInteraction(createParams)) {
        if (event.type === 'text_delta') {
          if (!stepText && accumulatedText.length > 0 && !/\s$/.test(accumulatedText) && !/^\s/.test(event.text)) {
            accumulatedText += '\n\n';
          }
          stepText += event.text;
          accumulatedText += event.text;
          if (!ctx.sideEffects.abortReply) {
            await params.streamHandle.update(accumulatedText);
          }
        } else if (event.type === 'tool_call') {
          stepToolCalls.push(event.call);
        } else if (event.type === 'citation') {
          if (!seenUrls.has(event.citation.url)) {
            seenUrls.add(event.citation.url);
            citations.push(event.citation);
          }
        } else if (event.type === 'completed') {
          stepInteractionId = event.result.interactionId;
          modelUsed = event.result.modelUsed;
          totalUsage.inputTokens += event.result.usage.inputTokens;
          totalUsage.cachedTokens += event.result.usage.cachedTokens;
          totalUsage.thoughtTokens += event.result.usage.thoughtTokens;
          totalUsage.outputTokens += event.result.usage.outputTokens;

          if (!stepText && event.result.text) {
            if (accumulatedText.length > 0 && !/\s$/.test(accumulatedText)) {
              accumulatedText += '\n\n';
            }
            stepText = event.result.text;
            accumulatedText += event.result.text;
          }
          for (const cit of event.result.citations) {
            if (!seenUrls.has(cit.url)) {
              seenUrls.add(cit.url);
              citations.push(cit);
            }
          }
          if (stepToolCalls.length === 0 && event.result.toolCalls.length > 0) {
            stepToolCalls.push(...event.result.toolCalls);
          }
        }
      }

      if (stepInteractionId) interactionIds.push(stepInteractionId);
      if (stepToolCalls.length === 0 || isFinalSynthesisStep) break;

      previousInteractionId = stepInteractionId || previousInteractionId;

      const remainingBudget = Math.max(0, maxTotalCalls - toolCallsExecuted);
      const resultParts = await Promise.all(
        stepToolCalls.map(async (call, idx) => {
          if (idx >= remainingBudget) {
            return {
              type: 'function_result' as const,
              callId: call.id,
              name: call.name,
              result: {
                ok: false,
                code: 'RATE_LIMITED',
                error: 'Tool call limit for this turn reached. Answer using the info already gathered.',
              },
              isError: true,
            };
          }
          toolCallsExecuted += 1;
          try {
            const dispatched = await session.dispatch(call.name, call.args);
            const output: Record<string, unknown> = dispatched.ok
              ? { ok: true, ...dispatched.data }
              : { ok: false, code: dispatched.code, error: dispatched.error };

            return {
              type: 'function_result' as const,
              callId: call.id,
              name: call.name,
              result: output,
              isError: !dispatched.ok,
            };
          } catch (err) {
            logger.warn({ err, tool: call.name }, 'Tool dispatch failed');
            return {
              type: 'function_result' as const,
              callId: call.id,
              name: call.name,
              result: {
                ok: false,
                error: toSafeUserError(err, 'That action failed right now.'),
              },
              isError: true,
            };
          }
        }),
      );

      if (ctx.sideEffects.abortReply) {
        break;
      }

      statelessHistory.push({
        role: 'model',
        parts: stepToolCalls.map((c) => ({
          type: 'function_call' as const,
          id: c.id,
          name: c.name,
          args: c.args,
        })),
      });
      const toolTurn: LlmTurnMessage = { role: 'tool', parts: resultParts };
      statelessHistory.push(toolTurn);
      currentInput = [toolTurn];
    }

    for (const cit of ctx.sideEffects.extraCitations) {
      if (!seenUrls.has(cit.url)) {
        seenUrls.add(cit.url);
        citations.push(cit);
      }
    }

    return {
      finalText: accumulatedText.trim(),
      modelUsed,
      citations,
      totalUsage,
      interactionIds,
      toolCallsExecuted,
      memoryMutated: ctx.sideEffects.memoryMutated,
      sideEffects: ctx.sideEffects,
    };
  }
}
