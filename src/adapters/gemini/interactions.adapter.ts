import type { GoogleGenAI } from '@google/genai';
import {
  DEFAULT_CHAT_FALLBACK_CHAIN,
  FORCED_THINKING_LEVEL,
  MAX_OUTPUT_TOKENS,
  MODELS,
  isGemmaModel,
  resolveWireThinkingLevel,
  type ChatModelId,
  type ModelId,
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
  ToolDeclaration,
} from '../../core/ports/llm.port.js';
import { ExternalServiceError, SafetyBlockedError } from '../../shared/errors.js';
import { logger } from '../../shared/logger.js';
import { extractHttpStatus, GeminiRetryCircuit } from './retry-circuit.js';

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

const GEMMA_GHOST_THOUGHT_RE = /<\|channel>thought[\s\S]*?<channel\|>/g;

export function stripGemmaGhostThoughts(text: string): string {
  return text.replace(GEMMA_GHOST_THOUGHT_RE, '');
}

export function sanitizeToolParameters(
  params: Record<string, unknown>,
): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params)) {
    if (k === '$schema' || k === 'additionalProperties') continue;
    if (k === 'properties' && v && typeof v === 'object' && Object.keys(v).length === 0) {
      continue;
    }
    if (k === 'required' && Array.isArray(v) && v.length === 0) {
      continue;
    }
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      clean[k] = sanitizeToolParameters(v as Record<string, unknown>);
    } else {
      clean[k] = v;
    }
  }
  return Object.keys(clean).length > 0 ? clean : { type: 'object' };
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

function serializePart(
  part: LlmMessagePart,
  targetModel: string,
  stripImagesOnGemma = false,
): Record<string, unknown> | null {
  const gemma = isGemmaModel(targetModel);

  if (part.type === 'text') {
    return { type: 'text', text: part.text };
  }
  if (part.type === 'function_result') {
    return {
      type: 'function_result',
      call_id: part.callId,
      name: part.name,
      result: gemma ? JSON.stringify(part.result) : part.result,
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

  if (gemma) {
    if (mediaType !== 'image' || stripImagesOnGemma) {
      return {
        type: 'text',
        text: `[Attached ${mediaType}: ${m.fileName ?? m.mimeType} — skipped on Gemma fallback]`,
      };
    }
    const imgPayload: Record<string, unknown> = {
      type: 'image',
      mime_type: m.mimeType,
    };
    if (m.uri) imgPayload['uri'] = m.uri;
    if (m.dataBase64) imgPayload['data'] = m.dataBase64;
    return imgPayload;
  }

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

function serializeInput(
  turns: LlmTurnMessage[],
  targetModel: string,
  stripImagesOnGemma = false,
): unknown {
  if (turns.length === 1 && turns[0]!.role === 'tool') {
    return turns[0]!.parts
      .map((p) => serializePart(p, targetModel, stripImagesOnGemma))
      .filter(Boolean);
  }
  return turns.map((turn) => ({
    role: turn.role,
    content: turn.parts
      .map((p) => serializePart(p, targetModel, stripImagesOnGemma))
      .filter(Boolean),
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

export function shouldFallbackToNextModel(error: unknown): boolean {
  if (error instanceof SafetyBlockedError) return false;
  const status = extractHttpStatus(error);
  if (status === 401 || status === 402 || status === 403 || status === 499) {
    return false;
  }
  if (status === 429 || status === 404 || status === 500 || status === 503 || status === 504) {
    return true;
  }
  if (error instanceof ExternalServiceError) {
    const details = error.details ?? {};
    if (details['aborted']) return false;
    const detailStatus = typeof details['status'] === 'number' ? details['status'] : undefined;
    if (detailStatus === 401 || detailStatus === 402 || detailStatus === 403) return false;
    return true;
  }
  return true;
}

export function buildModelAwareInteractionPayload(
  params: LlmCreateParams,
  targetModel: ModelId,
  stream: boolean,
  opts?: { stateless?: boolean; stripImagesOnGemma?: boolean },
): Record<string, unknown> {
  const gemma = isGemmaModel(targetModel);
  const toolsList: Record<string, unknown>[] = [];
  const hasCustomTools = Boolean(params.tools && params.tools.length > 0);

  if (params.tools && params.tools.length > 0) {
    for (const tool of params.tools as ToolDeclaration[]) {
      toolsList.push({
        type: 'function',
        name: tool.name,
        description: tool.description,
        parameters: sanitizeToolParameters(tool.parameters),
      });
    }
  }

  if (!gemma && params.enableUrlContext) {
    toolsList.push({ type: 'url_context' });
  }
  if (params.enableGoogleSearch && (!gemma || !hasCustomTools)) {
    toolsList.push({ type: 'google_search' });
  }
  if (!gemma && params.fileSearchStoreName) {
    toolsList.push({
      type: 'file_search',
      file_search_store_names: [params.fileSearchStoreName],
    });
  }

  const turns =
    opts?.stateless && params.statelessFallbackInput
      ? params.statelessFallbackInput
      : params.input;

  const payload: Record<string, unknown> = {
    model: targetModel,
    system_instruction: params.systemInstruction,
    input: serializeInput(turns, targetModel, opts?.stripImagesOnGemma ?? false),
    stream,
    safety_settings: params.safetySettings ?? GEMINI_SAFETY_SETTINGS,
    generation_config: {
      thinking_level: resolveWireThinkingLevel(targetModel, FORCED_THINKING_LEVEL),
      max_output_tokens: params.maxOutputTokens ?? MAX_OUTPUT_TOKENS,
    },
  };

  if (toolsList.length > 0) {
    payload['tools'] = toolsList;
  }
  if (!opts?.stateless && params.previousInteractionId) {
    payload['previous_interaction_id'] = params.previousInteractionId;
  }
  if (params.background) {
    payload['background'] = true;
  }
  if (params.flex && !gemma) {
    payload['service_tier'] = 'flex';
  }

  return payload;
}

export class GeminiInteractionsAdapter implements ILlmPort {
  private readonly interactions: RawInteractionsClient;
  private readonly fallbackChain: readonly ChatModelId[];
  private readonly circuits = new Map<string, GeminiRetryCircuit>();

  constructor(
    client: GoogleGenAI,
    fallbackChain: readonly ChatModelId[] = DEFAULT_CHAT_FALLBACK_CHAIN,
  ) {
    this.interactions = (client as unknown as { interactions: RawInteractionsClient }).interactions;
    this.fallbackChain =
      fallbackChain.length > 0 ? fallbackChain : DEFAULT_CHAT_FALLBACK_CHAIN;
  }

  private getCircuit(model: string): GeminiRetryCircuit {
    let c = this.circuits.get(model);
    if (!c) {
      c = new GeminiRetryCircuit({ name: `interactions:${model}`, maxRetries: 2 });
      this.circuits.set(model, c);
    }
    return c;
  }

  private resolveModelOrder(requested?: ModelId): ModelId[] {
    const first = requested ?? this.fallbackChain[0] ?? MODELS.PRIMARY;
    const order: ModelId[] = [first];
    for (const fb of this.fallbackChain) {
      if (!order.includes(fb)) order.push(fb);
    }
    return order;
  }

  async createInteraction(params: LlmCreateParams): Promise<LlmInteractionResult> {
    const models = this.resolveModelOrder(params.model);
    let lastError: unknown;

    for (let i = 0; i < models.length; i++) {
      const targetModel = models[i]!;
      const isFallbackAttempt = i > 0;
      const circuit = this.getCircuit(targetModel);
      const payload = buildModelAwareInteractionPayload(params, targetModel, false, {
        stateless: isFallbackAttempt && Boolean(params.previousInteractionId),
      });

      try {
        const raw = (await circuit.execute(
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
            fallbackUsed: isFallbackAttempt,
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
        lastError = classified;
        if (i < models.length - 1 && shouldFallbackToNextModel(classified)) {
          logger.warn(
            { fromModel: targetModel, nextModel: models[i + 1], err: classified.message },
            'Primary model failed; falling back to next model in chain',
          );
          continue;
        }
        throw classified;
      }
    }

    throw lastError ?? new ExternalServiceError('All chat models in fallback chain failed.');
  }

  async *streamInteraction(params: LlmCreateParams): AsyncIterable<LlmStreamEvent> {
    const models = this.resolveModelOrder(params.model);
    let lastError: unknown;

    for (let i = 0; i < models.length; i++) {
      const targetModel = models[i]!;
      const isFallbackAttempt = i > 0;
      const circuit = this.getCircuit(targetModel);
      const payload = buildModelAwareInteractionPayload(params, targetModel, true, {
        stateless: isFallbackAttempt && Boolean(params.previousInteractionId),
      });

      let stream: AsyncIterable<unknown>;
      try {
        stream = (await circuit.execute(
          () => this.interactions.create(payload),
          params.signal,
        )) as AsyncIterable<unknown>;
      } catch (err) {
        const classified = classifyGeminiError(err);
        lastError = classified;
        if (i < models.length - 1 && shouldFallbackToNextModel(classified)) {
          logger.warn(
            { fromModel: targetModel, nextModel: models[i + 1], err: classified.message },
            'Stream open failed; falling back to next model in chain',
          );
          continue;
        }
        throw classified;
      }

      let emittedAnyText = false;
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
              const cleanedDelta = isGemmaModel(targetModel)
                ? stripGemmaGhostThoughts(delta['text'])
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

        logger.info(
          {
            model: targetModel,
            fallbackUsed: isFallbackAttempt,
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
        lastError = classified;
        if (!emittedAnyText && i < models.length - 1 && shouldFallbackToNextModel(classified)) {
          logger.warn(
            { fromModel: targetModel, nextModel: models[i + 1], err: classified.message },
            'Stream errored before output; falling back to next model in chain',
          );
          continue;
        }
        throw classified;
      }
    }

    throw lastError ?? new ExternalServiceError('All chat models in fallback chain failed.');
  }

  async deleteInteraction(interactionId: string): Promise<void> {
    try {
      await this.getCircuit(MODELS.PRIMARY).execute(() => this.interactions.delete(interactionId));
    } catch (err) {
      logger.warn({ err, interactionId }, 'Failed to delete Gemini interaction');
    }
  }
}
