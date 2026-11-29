import { LIMITS } from '../../config/limits.config.js';
import {
  FORCED_THINKING_LEVEL,
  MAX_OUTPUT_TOKENS,
  MODELS,
  type ModelId,
} from '../../config/models.config.js';
import { GEMINI_SAFETY_SETTINGS } from '../../config/safety.config.js';
import { logger } from '../../shared/logger.js';
import type {
  ILlmPort,
  LlmCitation,
  LlmCreateParams,
  LlmToolCall,
  LlmTurnMessage,
  LlmUsage,
  ToolDeclaration,
} from '../ports/llm.port.js';
import type { StreamReplyHandle } from '../ports/transport.port.js';
import {
  MEMORY_TOOL_DECLARATIONS,
  MEMORY_TOOL_NAMES,
  type MemoryToolExecutionContext,
  type MemoryToolsExecutor,
} from './tools/memory.tools.js';
import {
  TIME_TOOL_DECLARATIONS,
  type TimeToolExecutionContext,
  type TimeToolsExecutor,
} from './tools/time.tools.js';

export interface ToolLoopRunParams {
  model?: ModelId;
  systemInstruction: string;
  initialInput: LlmTurnMessage[];
  enableUrlContext: boolean;
  enableGoogleSearch: boolean;
  fileSearchStoreName?: string;
  streamHandle: StreamReplyHandle;
  toolContext: TimeToolExecutionContext;
  memoryToolContext?: MemoryToolExecutionContext;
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
}

export class ToolLoopOrchestrator {
  constructor(
    private readonly llm: ILlmPort,
    private readonly timeTools: TimeToolsExecutor,
    private readonly memoryTools?: MemoryToolsExecutor,
  ) {}

  async run(params: ToolLoopRunParams): Promise<ToolLoopRunResult> {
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
    let memoryMutated = false;
    let modelUsed: ModelId = params.model ?? MODELS.PRIMARY;
    let urlContextAllowed = params.enableUrlContext;
    let searchMemoryExecuted = false;

    for (let step = 0; step < LIMITS.CONCURRENCY.MAX_TOOL_ITERATIONS; step++) {
      const activeTools: ToolDeclaration[] = [...TIME_TOOL_DECLARATIONS];
      const memCtx = params.memoryToolContext;
      if (this.memoryTools && memCtx) {
        for (const decl of MEMORY_TOOL_DECLARATIONS) {
          if (decl.name === MEMORY_TOOL_NAMES.SEARCH_MEMORY && urlContextAllowed) {
            continue;
          }
          if (
            decl.name === MEMORY_TOOL_NAMES.GET_SOCIAL_CONTEXT &&
            !memCtx.serverMemoryEnabled
          ) {
            continue;
          }
          if (
            decl.name !== MEMORY_TOOL_NAMES.GET_SOCIAL_CONTEXT &&
            !memCtx.userMemoryEnabled
          ) {
            continue;
          }
          activeTools.push(decl);
        }
      }

      const createParams: LlmCreateParams = {
        model: params.model ?? MODELS.PRIMARY,
        systemInstruction: params.systemInstruction,
        input: currentInput,
        statelessFallbackInput: statelessHistory,
        previousInteractionId,
        tools: activeTools,
        enableUrlContext: urlContextAllowed && !searchMemoryExecuted,
        enableGoogleSearch: params.enableGoogleSearch,
        fileSearchStoreName: params.fileSearchStoreName,
        thinkingLevel: FORCED_THINKING_LEVEL,
        maxOutputTokens: MAX_OUTPUT_TOKENS,
        safetySettings: GEMINI_SAFETY_SETTINGS,
        signal: params.signal,
      };

      const stepToolCalls: LlmToolCall[] = [];
      let stepInteractionId = '';
      let stepText = '';

      for await (const event of this.llm.streamInteraction(createParams)) {
        if (event.type === 'text_delta') {
          stepText += event.text;
          accumulatedText += event.text;
          await params.streamHandle.update(accumulatedText);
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
      if (stepToolCalls.length === 0) break;

      previousInteractionId = stepInteractionId || previousInteractionId;

      const resultParts = await Promise.all(
        stepToolCalls.map(async (call) => {
          toolCallsExecuted += 1;
          try {
            let output: Record<string, unknown>;
            if (this.memoryTools && memCtx && this.memoryTools.isMemoryTool(call.name)) {
              if (call.name === MEMORY_TOOL_NAMES.SEARCH_MEMORY) {
                if (urlContextAllowed) {
                  output = {
                    ok: false,
                    error: 'search_memory is disabled on turns with url_context to prevent data exfiltration.',
                  };
                } else {
                  searchMemoryExecuted = true;
                  urlContextAllowed = false;
                  output = await this.memoryTools.execute(call.name, call.args, memCtx);
                }
              } else {
                output = await this.memoryTools.execute(call.name, call.args, memCtx);
                if (
                  output['ok'] === true &&
                  (call.name === MEMORY_TOOL_NAMES.SAVE_MEMORY ||
                    call.name === MEMORY_TOOL_NAMES.FORGET_MEMORY)
                ) {
                  memoryMutated = true;
                }
              }
            } else {
              output = await this.timeTools.execute(call.name, call.args, params.toolContext);
            }

            return {
              type: 'function_result' as const,
              callId: call.id,
              name: call.name,
              result: output,
              isError: output['ok'] === false,
            };
          } catch (err) {
            logger.warn({ err, tool: call.name }, 'Tool execution failed');
            return {
              type: 'function_result' as const,
              callId: call.id,
              name: call.name,
              result: {
                ok: false,
                error: err instanceof Error ? err.message : 'Tool execution failed',
              },
              isError: true,
            };
          }
        }),
      );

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

    return {
      finalText: accumulatedText.trim(),
      modelUsed,
      citations,
      totalUsage,
      interactionIds,
      toolCallsExecuted,
      memoryMutated,
    };
  }
}
