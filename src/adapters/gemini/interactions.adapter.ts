import type { GoogleGenAI } from '@google/genai';
import {
  MAX_OUTPUT_TOKENS,
  MODELS,
  type ThinkingLevel,
} from '../../config/models.config.js';
import {
  GEMINI_SAFETY_SETTINGS,
  SAFETY_ERROR_CODES,
} from '../../config/safety.config.js';
import type {
  ILlmPort,
  LlmCitation,
  LlmCreateParams,
  LlmInteractionResult,
  LlmMessagePart,
  LlmStreamEvent,
  LlmToolCall,
  LlmTurnMessage,
  LlmUsage,
} from '../../core/ports/llm.port.js';
import { ExternalServiceError, SafetyBlockedError } from '../../shared/errors.js';
import { logger } from '../../shared/logger.js';
import { extractHttpStatus, GeminiRetryCircuit } from './retry-circuit.js';

const ALLOWED_THINKING_LEVELS = new Set<ThinkingLevel>(['low', 'medium', 'high', 'xhigh']);

interface RawInteractionsClient {
  create(params: Record<string, unknown>): Promise<unknown>;
  delete(id: string): Promise<unknown>;
}

interface PendingToolStep {
  id: string;
  name: string;
  argsBuffer: string;
  parsedArgs?: Record<string, unknown>;
  emitted: boolean;
}

function normalizeThinkingLevel(level?: string): ThinkingLevel {
  if (level && ALLOWED_THINKING_LEVELS.has(level as ThinkingLevel)) {
    return level as ThinkingLevel;
  }
  return 'low';
}

function safeParseToolArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return { value: parsed };
    } catch {
      return {};
    }
  }
  return {};
}

function extractUsage(rawUsage: unknown): LlmUsage {
  const u = (rawUsage && typeof rawUsage === 'object' ? rawUsage : {}) as Record<string, unknown>;
  return {
    inputTokens: Number(u['total_input_tokens'] ?? u['input_tokens'] ?? 0) || 0,
    cachedTokens: Number(u['total_cached_tokens'] ?? u['cached_tokens'] ?? 0) || 0,
    thoughtTokens: Number(u['total_thought_tokens'] ?? u['thought_tokens'] ?? 0) || 0,
    outputTokens: Number(u['total_output_tokens'] ?? u['output_tokens'] ?? 0) || 0,
  };
}

function serializePart(part: LlmMessagePart): Record<string, unknown> {
  if (part.type === 'text') {
    return { type: 'text', text: part.text };
  }
  if (part.type === 'function_result') {
    return {
      type: 'function_result',
      call_id: part.callId,
      name: part.name,
      result: part.result,
      is_error: Boolean(part.isError),
    };
  }
  if (part.type === 'function_call') {
    return {
      type: 'function_call',
      id: part.id,
      name: part.name,
      arguments: part.args,
    };
  }

  const m = part.media;
  const mediaType = m.mimeType.startsWith('image/')
    ? 'image'
    : m.mimeType.startsWith('video/')
      ? 'video'
      : m.mimeType.startsWith('audio/')
        ? 'audio'
        : 'document';
  const mediaPayload: Record<string, unknown> = {
    type: mediaType,
    mime_type: m.mimeType,
  };
  if (m.uri) mediaPayload['uri'] = m.uri;
  if (m.dataBase64) mediaPayload['data'] = m.dataBase64;
  if (m.resolution) mediaPayload['resolution'] = m.resolution;

  if (mediaType === 'video' && m.processingMode) {
    mediaPayload['processing'] = m.processingMode;
  } else if (m.pageOptions || m.spreadsheetOptions) {
    const processing: Record<string, unknown> = { type: 'static' };
    if (m.pageOptions) {
      processing['page_options'] = {
        start_page: m.pageOptions.startPage,
        end_page: m.pageOptions.endPage,
        content_layers: m.pageOptions.contentLayers ?? ['page_text'],
      };
    }
    if (m.spreadsheetOptions) {
      const sheetOpts: Record<string, unknown> = {
        content_layers: m.spreadsheetOptions.contentLayers ?? ['data', 'formulas'],
      };
      if (m.spreadsheetOptions.sheetIndex !== undefined) {
        sheetOpts['sheet_index'] = m.spreadsheetOptions.sheetIndex;
      }
      if (m.spreadsheetOptions.visibleCells) {
        sheetOpts['visible_cells'] = m.spreadsheetOptions.visibleCells;
      }
      processing['spreadsheet_options'] = sheetOpts;
    }
    mediaPayload['processing'] = processing;
  }
  return mediaPayload;
}

function serializeInput(turns: LlmTurnMessage[]): unknown {
  // Single tool-result continuation turn can pass function_result items directly
  if (turns.length === 1 && turns[0]!.role === 'tool') {
    return turns[0]!.parts.map(serializePart);
  }
  return turns.map((turn) => ({
    role: turn.role,
    content: turn.parts.map(serializePart),
  }));
}

function extractCitations(source: unknown, seen: Set<string>, out: LlmCitation[]): void {
  if (!source || typeof source !== 'object') return;
  const obj = source as Record<string, unknown>;

  const annotations = obj['annotations'];
  if (Array.isArray(annotations)) {
    for (const ann of annotations) {
      if (!ann || typeof ann !== 'object') continue;
      const a = ann as Record<string, unknown>;
      const nested = (a['url_citation'] as Record<string, unknown> | undefined) ?? a;
      const url = typeof nested['url'] === 'string' ? nested['url'] : undefined;
      if (!url || seen.has(url)) continue;
      seen.add(url);
      out.push({
        url,
        title: typeof nested['title'] === 'string' ? nested['title'] : undefined,
        snippet: typeof nested['snippet'] === 'string' ? nested['snippet'] : undefined,
        source: a['type'] === 'url_citation' ? 'url_context' : 'google_search',
      });
    }
  }

  const grounding = obj['grounding_metadata'] as Record<string, unknown> | undefined;
  if (grounding && typeof grounding === 'object') {
    const chunks = grounding['grounding_chunks'] ?? grounding['chunks'];
    if (Array.isArray(chunks)) {
      for (const chunk of chunks) {
        if (!chunk || typeof chunk !== 'object') continue;
        const c = chunk as Record<string, unknown>;
        const web = (c['web'] as Record<string, unknown> | undefined) ?? c;
        const url =
          typeof web['uri'] === 'string'
            ? web['uri']
            : typeof web['url'] === 'string'
              ? web['url']
              : undefined;
        if (!url || seen.has(url)) continue;
        seen.add(url);
        out.push({
          url,
          title: typeof web['title'] === 'string' ? web['title'] : undefined,
          source: 'google_search',
        });
      }
    }
  }
}

function classifyGeminiError(error: unknown): Error {
  if (error instanceof SafetyBlockedError || error instanceof ExternalServiceError) {
    return error;
  }
  const errObj = (error && typeof error === 'object' ? error : {}) as Record<string, unknown>;
  const code = typeof errObj['code'] === 'string' ? errObj['code'].toLowerCase() : '';
  const message = error instanceof Error ? error.message : String(error);
  const lower = message.toLowerCase();
  const status = extractHttpStatus(error);

  if (
    SAFETY_ERROR_CODES.has(code) ||
    (status === 400 &&
      (lower.includes('safety') ||
        lower.includes('jailbreak') ||
        lower.includes('prohibited_content') ||
        lower.includes('blocklist')))
  ) {
    return new SafetyBlockedError(code || 'safety', message, error);
  }

  return new ExternalServiceError(
    `Gemini Interactions API error: ${message}`,
    { service: 'gemini', status, code: code || undefined },
    error,
  );
}

export class GeminiInteractionsAdapter implements ILlmPort {
  private readonly interactions: RawInteractionsClient;
  private readonly circuit: GeminiRetryCircuit;

  constructor(client: GoogleGenAI, circuit?: GeminiRetryCircuit) {
    this.interactions = (client as unknown as { interactions: RawInteractionsClient }).interactions;
    this.circuit = circuit ?? new GeminiRetryCircuit({ name: 'gemini-interactions' });
  }

  private buildPayload(params: LlmCreateParams, stream: boolean): Record<string, unknown> {
    const toolsList: Record<string, unknown>[] = [];

    if (params.tools && params.tools.length > 0) {
      for (const tool of params.tools) {
        toolsList.push({
          type: 'function',
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        });
      }
    }
    if (params.enableUrlContext) {
      toolsList.push({ type: 'url_context' });
    }
    if (params.enableGoogleSearch) {
      toolsList.push({ type: 'google_search' });
    }
    if (params.fileSearchStoreName) {
      toolsList.push({
        type: 'file_search',
        file_search_store_names: [params.fileSearchStoreName],
      });
    }

    // Strict Gemini 4 Hydrogen guardrails:
    // ONLY thinking_level + max_output_tokens (never thinking_budget, minimal, temperature, top_p, top_k).
    const payload: Record<string, unknown> = {
      model: params.model ?? MODELS.PRIMARY,
      system_instruction: params.systemInstruction,
      input: serializeInput(params.input),
      stream,
      safety_settings: params.safetySettings ?? GEMINI_SAFETY_SETTINGS,
      generation_config: {
        thinking_level: normalizeThinkingLevel(params.thinkingLevel),
        max_output_tokens: params.maxOutputTokens ?? MAX_OUTPUT_TOKENS,
      },
    };

    if (toolsList.length > 0) {
      payload['tools'] = toolsList;
    }
    if (params.previousInteractionId) {
      payload['previous_interaction_id'] = params.previousInteractionId;
    }
    if (params.background) {
      payload['background'] = true;
    }
    if (params.flex) {
      payload['service_tier'] = 'flex';
    }

    return payload;
  }

  async createInteraction(params: LlmCreateParams): Promise<LlmInteractionResult> {
    const payload = this.buildPayload(params, false);
    try {
      const raw = (await this.circuit.execute(
        () => this.interactions.create(payload),
        params.signal,
      )) as Record<string, unknown>;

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
          if (typeof step['text'] === 'string') {
            text += step['text'];
          } else if (typeof step['content'] === 'string') {
            text += step['content'];
          } else if (Array.isArray(step['content'])) {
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

      const usage = extractUsage(raw['usage']);
      logger.info(
        {
          model: MODELS.PRIMARY,
          interactionId,
          inputTokens: usage.inputTokens,
          total_cached_tokens: usage.cachedTokens,
          thoughtTokens: usage.thoughtTokens,
          outputTokens: usage.outputTokens,
        },
        'Gemini interaction completed',
      );

      return { interactionId, text, toolCalls, citations, usage };
    } catch (error) {
      throw classifyGeminiError(error);
    }
  }

  async *streamInteraction(params: LlmCreateParams): AsyncIterable<LlmStreamEvent> {
    const payload = this.buildPayload(params, true);

    let stream: AsyncIterable<unknown>;
    try {
      stream = (await this.circuit.execute(
        () => this.interactions.create(payload),
        params.signal,
      )) as AsyncIterable<unknown>;
    } catch (error) {
      throw classifyGeminiError(error);
    }

    let interactionId = '';
    let fullText = '';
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
          if (inter && typeof inter['id'] === 'string') {
            interactionId = inter['id'];
          }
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
            fullText += delta['text'];
            yield { type: 'text_delta', text: delta['text'] };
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
            if (typeof delta['name'] === 'string' && delta['name']) {
              entry.name = delta['name'];
            }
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
          const inter = (ev['interaction'] as Record<string, unknown> | undefined) ?? ev;
          if (typeof inter['id'] === 'string') interactionId = inter['id'];
          if (inter['usage']) finalUsage = extractUsage(inter['usage']);
          extractCitations(inter, seenUrls, citations);

          // Also inspect interaction.steps for any function_call not already emitted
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

      // Flush any remaining buffered tool steps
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

      logger.info(
        {
          model: MODELS.PRIMARY,
          interactionId,
          inputTokens: finalUsage.inputTokens,
          total_cached_tokens: finalUsage.cachedTokens,
          thoughtTokens: finalUsage.thoughtTokens,
          outputTokens: finalUsage.outputTokens,
          toolCalls: finalizedToolCalls.length,
        },
        'Gemini streamed interaction completed',
      );

      yield {
        type: 'completed',
        result: {
          interactionId,
          text: fullText,
          toolCalls: finalizedToolCalls,
          citations,
          usage: finalUsage,
        },
      };
    } catch (error) {
      throw classifyGeminiError(error);
    }
  }

  async deleteInteraction(interactionId: string): Promise<void> {
    try {
      await this.circuit.execute(() => this.interactions.delete(interactionId));
    } catch (err) {
      logger.warn({ err, interactionId }, 'Failed to delete Gemini interaction');
    }
  }
}
