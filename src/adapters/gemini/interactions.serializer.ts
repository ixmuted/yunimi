import type { GoogleGenAI } from '@google/genai';
import {
  FORCED_THINKING_LEVEL,
  MAX_OUTPUT_TOKENS,
  isGemmaModel,
  resolveWireThinkingLevel,
  supportsMidConversationSystemInput,
  type ModelId,
} from '../../config/models.config.js';
import {
  GEMINI_SAFETY_SETTINGS,
  SAFETY_ERROR_CODES,
} from '../../config/safety.config.js';
import type {
  LlmCitation,
  LlmCreateParams,
  LlmMessagePart,
  LlmMidConversationUpdate,
  LlmTurnMessage,
  LlmUsage,
  ToolDeclaration,
} from '../../core/ports/llm.port.js';
import { ExternalServiceError, SafetyBlockedError } from '../../shared/errors.js';
import { extractHttpStatus } from './retry-circuit.js';

export interface RawInteractionsClient {
  create(params: Record<string, unknown>): Promise<unknown>;
  delete(id: string): Promise<unknown>;
}

export interface PendingToolStep {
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

const THOUGHT_OPEN = '<|channel>thought';
const THOUGHT_CLOSE = '<channel|>';

/**
 * Stateful streaming filter that strips `<|channel>thought...<channel|>` blocks
 * even when the opening or closing markers are split across consecutive SSE deltas.
 */
export class GemmaStreamThoughtFilter {
  private insideThought = false;
  private pending = '';

  push(chunk: string): string {
    if (!chunk) return '';
    this.pending += chunk;
    let output = '';

    while (this.pending.length > 0) {
      if (this.insideThought) {
        const closeIdx = this.pending.indexOf(THOUGHT_CLOSE);
        if (closeIdx !== -1) {
          this.pending = this.pending.slice(closeIdx + THOUGHT_CLOSE.length);
          this.insideThought = false;
          continue;
        }
        // Retain only the tail that could be a prefix of THOUGHT_CLOSE
        if (this.pending.length > THOUGHT_CLOSE.length) {
          this.pending = this.pending.slice(-(THOUGHT_CLOSE.length - 1));
        }
        break;
      }

      const openIdx = this.pending.indexOf(THOUGHT_OPEN);
      if (openIdx !== -1) {
        output += this.pending.slice(0, openIdx);
        this.pending = this.pending.slice(openIdx + THOUGHT_OPEN.length);
        this.insideThought = true;
        continue;
      }

      // Hold back a potential partial prefix of THOUGHT_OPEN at the end of pending
      let hold = 0;
      const maxCheck = Math.min(this.pending.length, THOUGHT_OPEN.length - 1);
      for (let len = maxCheck; len >= 1; len--) {
        if (THOUGHT_OPEN.startsWith(this.pending.slice(-len))) {
          hold = len;
          break;
        }
      }
      output += this.pending.slice(0, this.pending.length - hold);
      this.pending = hold > 0 ? this.pending.slice(-hold) : '';
      break;
    }

    return output;
  }

  flush(): string {
    if (this.insideThought) {
      this.pending = '';
      this.insideThought = false;
      return '';
    }
    const rest = this.pending;
    this.pending = '';
    return rest;
  }
}

/**
 * Sanitizes JSON schema for Gemma 4 / Gemini constrained-decoding state machines:
 * - Strips `$schema` and `additionalProperties` (avoids MALFORMED_FUNCTION_CALL)
 * - For zero-argument tools, returns `{ type: 'object' }` (omitting empty `properties` / `required`)
 */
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

export function safeParseToolArgs(raw: unknown): Record<string, unknown> {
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

export function extractUsage(rawUsage: unknown): LlmUsage {
  const u = (rawUsage && typeof rawUsage === 'object' ? rawUsage : {}) as Record<string, unknown>;
  return {
    inputTokens: Number(u.total_input_tokens ?? u.input_tokens ?? 0) || 0,
    cachedTokens: Number(u.total_cached_tokens ?? u.cached_tokens ?? 0) || 0,
    thoughtTokens: Number(u.total_thought_tokens ?? u.thought_tokens ?? 0) || 0,
    outputTokens: Number(u.total_output_tokens ?? u.output_tokens ?? 0) || 0,
  };
}

export function serializePart(
  part: LlmMessagePart,
  targetModel: string,
  stripImagesOnGemma = false,
): Record<string, unknown> | null {
  const gemma = isGemmaModel(targetModel);

  if (part.type === 'text') {
    return { type: 'text', text: part.text };
  }
  if (part.type === 'function_result') {
    // Gemma 4 requires text-only function_result payloads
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

  // Gemma 4 (26B-A4B / 31B) supports text, images, and video (no audio or PDF documents)
  if (gemma) {
    const supported = mediaType === 'image' || mediaType === 'video';
    if (!supported || stripImagesOnGemma) {
      return {
        type: 'text',
        text: `[Attached ${mediaType}: ${m.fileName ?? m.mimeType} — skipped on Gemma fallback]`,
      };
    }
    const mediaOut: Record<string, unknown> = {
      type: mediaType,
      mime_type: m.mimeType,
    };
    if (m.uri) mediaOut.uri = m.uri;
    if (m.dataBase64) mediaOut.data = m.dataBase64;
    return mediaOut;
  }

  // Gemini 4 Hydrogen official schema (synced with user commit c9f8f70)
  const mediaPayload: Record<string, unknown> = {
    type: mediaType,
    mime_type: m.mimeType,
  };
  if (m.uri) mediaPayload.uri = m.uri;
  if (m.dataBase64) mediaPayload.data = m.dataBase64;
  if (m.resolution) mediaPayload.resolution = m.resolution;

  if (mediaType === 'video' && m.processingMode) {
    mediaPayload.processing = m.processingMode;
  } else if (m.pageOptions || m.spreadsheetOptions) {
    const processing: Record<string, unknown> = { type: 'static' };
    if (m.pageOptions) {
      processing.page_options = {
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
        sheetOpts.sheet_index = m.spreadsheetOptions.sheetIndex;
      }
      if (m.spreadsheetOptions.visibleCells) {
        sheetOpts.visible_cells = m.spreadsheetOptions.visibleCells;
      }
      processing.spreadsheet_options = sheetOpts;
    }
    mediaPayload.processing = processing;
  }
  return mediaPayload;
}

export function serializeInput(
  turns: LlmTurnMessage[],
  targetModel: string,
  stripImagesOnGemma = false,
): Array<Record<string, unknown>> {
  const steps: Array<Record<string, unknown>> = [];
  for (const turn of turns) {
    if (turn.role === 'tool') {
      for (const p of turn.parts) {
        const serialized = serializePart(p, targetModel, stripImagesOnGemma);
        if (serialized) steps.push(serialized);
      }
      continue;
    }

    const contentParts: Array<Record<string, unknown>> = [];
    const standaloneSteps: Array<Record<string, unknown>> = [];
    for (const p of turn.parts) {
      const serialized = serializePart(p, targetModel, stripImagesOnGemma);
      if (!serialized) continue;
      if (serialized.type === 'function_call' || serialized.type === 'function_result') {
        standaloneSteps.push(serialized);
      } else {
        contentParts.push(serialized);
      }
    }

    if (contentParts.length > 0) {
      steps.push({
        type: turn.role === 'model' ? 'model_output' : 'user_input',
        content: contentParts,
      });
    }
    for (const st of standaloneSteps) {
      steps.push(st);
    }
  }
  return steps;
}

export function extractCitations(source: unknown, seen: Set<string>, out: LlmCitation[]): void {
  if (!source || typeof source !== 'object') return;
  const obj = source as Record<string, unknown>;

  const annotations = obj.annotations;
  if (Array.isArray(annotations)) {
    for (const ann of annotations) {
      if (!ann || typeof ann !== 'object') continue;
      const a = ann as Record<string, unknown>;
      const nested = (a.url_citation as Record<string, unknown> | undefined) ?? a;
      const url = typeof nested.url === 'string' ? nested.url : undefined;
      if (!url || seen.has(url)) continue;
      seen.add(url);
      out.push({
        url,
        title: typeof nested.title === 'string' ? nested.title : undefined,
        snippet: typeof nested.snippet === 'string' ? nested.snippet : undefined,
        source: a.type === 'url_citation' ? 'url_context' : 'google_search',
      });
    }
  }

  const grounding = obj.grounding_metadata as Record<string, unknown> | undefined;
  if (grounding && typeof grounding === 'object') {
    const chunks = grounding.grounding_chunks ?? grounding.chunks;
    if (Array.isArray(chunks)) {
      for (const chunk of chunks) {
        if (!chunk || typeof chunk !== 'object') continue;
        const c = chunk as Record<string, unknown>;
        const web = (c.web as Record<string, unknown> | undefined) ?? c;
        const url =
          typeof web.uri === 'string'
            ? web.uri
            : typeof web.url === 'string'
              ? web.url
              : undefined;
        if (!url || seen.has(url)) continue;
        seen.add(url);
        out.push({
          url,
          title: typeof web.title === 'string' ? web.title : undefined,
          source: 'google_search',
        });
      }
    }
  }
}

export function classifyGeminiError(error: unknown): Error {
  if (error instanceof SafetyBlockedError || error instanceof ExternalServiceError) {
    return error;
  }
  const errObj = (error && typeof error === 'object' ? error : {}) as Record<string, unknown>;
  const code = typeof errObj.code === 'string' ? errObj.code.toLowerCase() : '';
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

/**
 * Determines whether an error should trigger fallback to the next model in the chain
 * (`gemini-4-hydrogen` -> `gemma-4-31b-it` -> `gemma-4-26b-a4b-it`).
 * NEVER falls back on 401/402/403 auth errors or safety blocks.
 */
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
    if (details.aborted) return false;
    const detailStatus = typeof details.status === 'number' ? details.status : undefined;
    if (detailStatus === 401 || detailStatus === 402 || detailStatus === 403) return false;
    return true;
  }
  return true;
}

/**
 * Builds an Interactions API payload tailored to either Gemini 4 Hydrogen or Gemma 4 (31B / 26B A4B):
 * - Everything runs on low thinking: `'low'` on Hydrogen, `'minimal'` on Gemma 4.
 * - Gemma 4 strips built-in tools (`url_context`, `file_search`, and `google_search` when custom tools exist).
 * - Sanitizes custom function schemas (strips `$schema`, `additionalProperties`, empty `properties`/`required`).
 */
/**
 * Serializes a Gemini 4 Interactions API v1beta mid-conversation `system_input` step
 * supporting dynamic `added_tools` and `removed_tools` without invalidating prompt cache.
 */
export function serializeSystemInputStep(
  update: LlmMidConversationUpdate,
): Record<string, unknown> | null {
  const text = update.text?.trim();
  const removedNames = Array.from(
    new Set((update.removedToolNames ?? []).map((n) => n.trim()).filter(Boolean)),
  );
  const addedTools = (update.addedTools ?? []).filter((t) => t.name.trim().length > 0);

  if (!text && removedNames.length === 0 && addedTools.length === 0) {
    return null;
  }

  const step: Record<string, unknown> = { type: 'system_input' };
  if (text) {
    step.content = [{ type: 'text', text }];
  }
  if (removedNames.length > 0) {
    step.removed_tools = removedNames.map((name) => ({ type: 'function', name }));
  }
  if (addedTools.length > 0) {
    step.added_tools = addedTools.map((tool) => ({
      type: 'function',
      name: tool.name,
      description: tool.description,
      parameters: sanitizeToolParameters(tool.parameters),
    }));
  }
  return step;
}

export function buildModelAwareInteractionPayload(
  params: LlmCreateParams,
  targetModel: ModelId,
  stream: boolean,
  opts?: { stateless?: boolean; stripImagesOnGemma?: boolean },
): Record<string, unknown> {
  const gemma = isGemmaModel(targetModel);
  const toolsList: Record<string, unknown>[] = [];
  let customToolsAdded = 0;

  if (params.tools && params.tools.length > 0) {
    const allTools = params.tools as ToolDeclaration[];
    if (gemma) {
      // Gemma 4 does NOT support server-side tool_search / defer_loading and cannot combine
      // built-in google_search with custom functions in one call:
      // - If no non-search custom tools are needed AND search is requested, leave custom tools
      //   empty so Gemma uses native google_search directly in 1 call.
      // - If custom tools ARE active, include the custom `web_search` fallback tool alongside them.
      const routingActive = allTools.some((t) => t.deferLoading !== undefined);
      const webSearchTool = allTools.find((t) => t.name === 'web_search');
      const otherTools = allTools.filter((t) => t.name !== 'web_search');
      const routedOthers = routingActive
        ? otherTools.filter((t) => t.deferLoading === false)
        : otherTools;

      const allowGemmaSearch = params.allowGemmaSearch !== false;
      const useNativeSearchOnly =
        allowGemmaSearch && routedOthers.length === 0 && Boolean(params.enableGoogleSearch);
      const gemmaTools = useNativeSearchOnly
        ? []
        : allowGemmaSearch && webSearchTool && (routedOthers.length > 0 || !routingActive)
          ? [...routedOthers, webSearchTool]
          : routedOthers;

      for (const tool of gemmaTools) {
        toolsList.push({
          type: 'function',
          name: tool.name,
          description: tool.description,
          parameters: sanitizeToolParameters(tool.parameters),
        });
        customToolsAdded += 1;
      }
    } else {
      // Gemini models have native google_search + url_context combined with custom tools:
      // always strip the Gemma-only `web_search` fallback tool to avoid duplicate search tools.
      const geminiTools = allTools.filter((t) => t.name !== 'web_search');
      const hasDeferred = geminiTools.some((t) => t.deferLoading === true);
      if (hasDeferred) {
        toolsList.push({ type: 'tool_search' });
      }
      for (const tool of geminiTools) {
        const fnDecl: Record<string, unknown> = {
          type: 'function',
          name: tool.name,
          description: tool.description,
          parameters: sanitizeToolParameters(tool.parameters),
        };
        if (tool.deferLoading === true) {
          fnDecl.defer_loading = true;
          if (tool.shortDescription) {
            fnDecl.short_description = tool.shortDescription;
          }
        }
        toolsList.push(fnDecl);
        customToolsAdded += 1;
      }
    }
  }

  if (!gemma && params.enableUrlContext) {
    toolsList.push({ type: 'url_context' });
  }
  // Gemini 4 supports combining google_search with custom tools; Gemma 4 only supports
  // google_search when no custom function declarations are attached and allowGemmaSearch is true.
  const canAttachGemmaSearch = !gemma || (customToolsAdded === 0 && params.allowGemmaSearch !== false);
  if (params.enableGoogleSearch && canAttachGemmaSearch) {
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

  let systemInstruction = params.systemInstruction;
  const serializedSteps = serializeInput(turns, targetModel, opts?.stripImagesOnGemma ?? false);

  if (params.systemInput) {
    const canUseSystemInput = supportsMidConversationSystemInput(targetModel);
    if (canUseSystemInput) {
      // Interactions API rule: place at most one system_input directly before a user_input step,
      // never during a function_result loop step. Top-level `tools` MUST remain unchanged.
      const isFunctionResultStep = serializedSteps.some((st) => st.type === 'function_result');
      const firstUserIdx = serializedSteps.findIndex((st) => st.type === 'user_input');
      if (!isFunctionResultStep && firstUserIdx !== -1) {
        const sysStep = serializeSystemInputStep(params.systemInput);
        if (sysStep) {
          serializedSteps.splice(firstUserIdx, 0, sysStep);
        }
      }
    } else {
      // Models without `system_input` support (e.g. Gemma 4): fold tool deltas and text into
      // the stateless top-level tools & system_instruction so fallback never triggers HTTP 400.
      const removedSet = new Set(params.systemInput.removedToolNames ?? []);
      if (removedSet.size > 0) {
        for (let i = toolsList.length - 1; i >= 0; i--) {
          const t = toolsList[i];
          if (t?.type === 'function' && typeof t.name === 'string' && removedSet.has(t.name)) {
            toolsList.splice(i, 1);
          }
        }
      }
      for (const added of params.systemInput.addedTools ?? []) {
        const alreadyPresent = toolsList.some(
          (t) => t.type === 'function' && t.name === added.name,
        );
        if (!alreadyPresent) {
          toolsList.push({
            type: 'function',
            name: added.name,
            description: added.description,
            parameters: sanitizeToolParameters(added.parameters),
          });
        }
      }
      if (params.systemInput.text?.trim()) {
        systemInstruction = `${systemInstruction}

${params.systemInput.text.trim()}`;
      }
    }
  }

  const payload: Record<string, unknown> = {
    model: targetModel,
    system_instruction: systemInstruction,
    input: serializedSteps,
    stream,
    safety_settings: params.safetySettings ?? GEMINI_SAFETY_SETTINGS,
    generation_config: {
      thinking_level: resolveWireThinkingLevel(targetModel, FORCED_THINKING_LEVEL),
      max_output_tokens: params.maxOutputTokens ?? MAX_OUTPUT_TOKENS,
    },
  };

  if (toolsList.length > 0) {
    payload.tools = toolsList;
  }
  if (!opts?.stateless && params.previousInteractionId) {
    payload.previous_interaction_id = params.previousInteractionId;
  }
  if (params.background) {
    payload.background = true;
  }
  if (params.flex && !gemma) {
    payload.service_tier = 'flex';
  }

  return payload;
}

export function getRawInteractions(client: GoogleGenAI): RawInteractionsClient {
  return (client as unknown as { interactions: RawInteractionsClient }).interactions;
}
