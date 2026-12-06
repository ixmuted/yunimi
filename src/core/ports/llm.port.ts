import type { ModelId, ThinkingLevel } from '../../config/models.config.js';
import type { SafetySetting } from '../../config/safety.config.js';

export interface ToolDeclaration {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  /**
   * Gemini API Tool Retrieval (v1beta Interactions API):
   * Withholds full parameter schema until model retrieves it via server-side `tool_search`.
   * Automatically stripped on Gemma 4 fallback models.
   */
  deferLoading?: boolean;
  /** Compact summary shown during server-side tool retrieval when deferLoading is true. */
  shortDescription?: string;
}

export interface LlmMediaPart {
  kind: 'file_uri' | 'inline_base64' | 'url';
  mimeType: string;
  uri?: string;
  dataBase64?: string;
  fileName?: string;
  processingMode?: 'static' | 'agentic';
  resolution?: 'low' | 'medium' | 'high';
  pageOptions?: {
    startPage: number;
    endPage: number;
    contentLayers?: Array<'page_text' | 'page_image'>;
  };
  spreadsheetOptions?: {
    sheetIndex?: number;
    visibleCells?: string;
    contentLayers?: Array<'data' | 'formulas' | 'visual'>;
  };
}

export type LlmMessagePart =
  | { type: 'text'; text: string }
  | { type: 'media'; media: LlmMediaPart }
  | {
      type: 'function_call';
      id: string;
      name: string;
      args: Record<string, unknown>;
    }
  | {
      type: 'function_result';
      callId: string;
      name: string;
      result: Record<string, unknown>;
      isError?: boolean;
    };

export interface LlmTurnMessage {
  role: 'user' | 'model' | 'tool';
  parts: LlmMessagePart[];
}

export interface LlmToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface LlmCitation {
  title?: string;
  url: string;
  snippet?: string;
  source: 'url_context' | 'google_search' | 'file_search';
}

export interface LlmUsage {
  inputTokens: number;
  cachedTokens: number;
  thoughtTokens: number;
  outputTokens: number;
}

export type LlmStreamEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'thought_delta'; text: string }
  | { type: 'tool_call'; call: LlmToolCall }
  | { type: 'citation'; citation: LlmCitation }
  | { type: 'completed'; result: LlmInteractionResult }
  | { type: 'error'; code: string; message: string };

export interface LlmMidConversationUpdate {
  /** Optional text rule/note appended mid-session without breaking the prompt cache. */
  text?: string;
  /** Custom function tools to activate mid-session (excluded from top-level `tools`). */
  addedTools?: readonly ToolDeclaration[];
  /** Active custom function tool names to disable mid-session (kept in top-level `tools`). */
  removedToolNames?: readonly string[];
}

export interface LlmCreateParams {
  model?: ModelId;
  /** Optional explicit fallback chain (e.g. GEMINI_REQUIRED_FALLBACK_CHAIN for SummaryService). */
  fallbackChain?: readonly ModelId[];
  systemInstruction: string;
  input: LlmTurnMessage[];
  /** Full rolling turns used if a cross-model fallback must retry stateless without previousInteractionId. */
  statelessFallbackInput?: LlmTurnMessage[];
  previousInteractionId?: string;
  tools?: ToolDeclaration[];
  /**
   * Optional mid-conversation `system_input` step (Gemini 4 Interactions API v1beta):
   * enables/disables custom function tools or appends rules without invalidating prompt cache.
   * Automatically folded into top-level tools/system_instruction on Gemma 4 fallback.
   */
  systemInput?: LlmMidConversationUpdate;
  enableUrlContext?: boolean;
  enableGoogleSearch?: boolean;
  /** When false, Gemma fallback never uses native google_search (used for non-owner servers). */
  allowGemmaSearch?: boolean;
  fileSearchStoreName?: string;
  thinkingLevel: ThinkingLevel;
  maxOutputTokens?: number;
  safetySettings?: readonly SafetySetting[];
  background?: boolean;
  flex?: boolean;
  /** Optional per-user custom API key override (Groq or Gemini). Falls back to global keys if omitted. */
  customApiKey?: string;
  signal?: AbortSignal;
}

export interface LlmInteractionResult {
  interactionId: string;
  modelUsed: ModelId;
  text: string;
  toolCalls: LlmToolCall[];
  citations: LlmCitation[];
  usage: LlmUsage;
  finishReason?: string;
}

export interface ILlmPort {
  createInteraction(params: LlmCreateParams): Promise<LlmInteractionResult>;
  streamInteraction(params: LlmCreateParams): AsyncIterable<LlmStreamEvent>;
  deleteInteraction(interactionId: string): Promise<void>;
}
