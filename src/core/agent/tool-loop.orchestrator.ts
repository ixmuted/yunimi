import { LIMITS } from '../../config/limits.config.js';
import { MAX_OUTPUT_TOKENS, MODELS, type ThinkingLevel } from '../../config/models.config.js';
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
  TIME_TOOL_DECLARATIONS,
  type TimeToolExecutionContext,
  type TimeToolsExecutor,
} from './tools/time.tools.js';

export interface ToolLoopRunParams {
  systemInstruction: string;
  initialInput: LlmTurnMessage[];
  thinkingLevel: ThinkingLevel;
  enableUrlContext: boolean;
  enableGoogleSearch: boolean;
  fileSearchStoreName?: string;
  streamHandle: StreamReplyHandle;
  toolContext: TimeToolExecutionContext;
  signal?: AbortSignal;
}

export interface ToolLoopRunResult {
  finalText: string;
  citations: LlmCitation[];
  totalUsage: LlmUsage;
  interactionIds: string[];
  toolCallsExecuted: number;
}

export class ToolLoopOrchestrator {
  private readonly tools: ToolDeclaration[] = [...TIME_TOOL_DECLARATIONS];

  constructor(
    private readonly llm: ILlmPort,
    private readonly timeTools: TimeToolsExecutor,
  ) {}

  async run(params: ToolLoopRunParams): Promise<ToolLoopRunResult> {
    let previousInteractionId: string | undefined;
    let currentInput: LlmTurnMessage[] = params.initialInput;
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

    for (let step = 0; step < LIMITS.CONCURRENCY.MAX_TOOL_ITERATIONS; step++) {
      // IMPORTANT: Inside a tool loop, resend exact same tools, systemInstruction,
      // safetySettings, and generationConfig (thinkingLevel + maxOutputTokens)
      // alongside previousInteractionId.
      const createParams: LlmCreateParams = {
        model: MODELS.PRIMARY,
        systemInstruction: params.systemInstruction,
        input: currentInput,
        previousInteractionId,
        tools: this.tools,
        enableUrlContext: params.enableUrlContext,
        enableGoogleSearch: params.enableGoogleSearch,
        fileSearchStoreName: params.fileSearchStoreName,
        thinkingLevel: params.thinkingLevel,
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

      if (stepInteractionId) {
        interactionIds.push(stepInteractionId);
      }

      if (stepToolCalls.length === 0) {
        break;
      }

      previousInteractionId = stepInteractionId || previousInteractionId;

      const resultParts = await Promise.all(
        stepToolCalls.map(async (call) => {
          toolCallsExecuted += 1;
          try {
            const output = await this.timeTools.execute(
              call.name,
              call.args,
              params.toolContext,
            );
            return {
              type: 'function_result' as const,
              callId: call.id,
              name: call.name,
              result: output,
              isError: output['ok'] === false,
            };
          } catch (err) {
            logger.warn({ err, tool: call.name }, 'Time tool execution failed');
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

      currentInput = [{ role: 'tool', parts: resultParts }];
    }

    return {
      finalText: accumulatedText.trim(),
      citations,
      totalUsage,
      interactionIds,
      toolCallsExecuted,
    };
  }
}
