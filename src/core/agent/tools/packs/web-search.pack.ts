import { FORCED_THINKING_LEVEL, MODELS } from '../../../../config/models.config.js';
import { getSafetySettings } from '../../../../config/safety.config.js';
import { logger } from '../../../../shared/logger.js';
import type { ILlmPort, ToolDeclaration } from '../../../ports/llm.port.js';
import type {
  ICapabilityPack,
  ToolDispatchResult,
  ToolExecutionContext,
  ToolPermissionSpec,
} from '../tool.types.js';

type WebSearchAction = 'search';

const MAX_QUERY_CHARS = 300;
const SEARCH_MAX_OUTPUT_TOKENS = 600;

const LEAN_SEARCH_SYSTEM_PROMPT = [
  'You are a fast web search helper.',
  'Use Google Search to find accurate, up-to-date facts for the query.',
  'Return a concise factual summary (3-6 short points) with key numbers, dates, and source names.',
  'Do not add roleplay, filler, or speculation.',
].join(' ');

/**
 * Gemma-only fallback web search tool:
 * - Automatically stripped on Gemini models (which have native google_search + custom tools).
 * - On Gemma 4 fallback (which cannot mix built-in google_search with custom tools in one request),
 *   this tool runs a lean, single-shot Gemma 4 26B call with `tools: []` and `enableGoogleSearch: true`,
 *   returning grounded facts and citations with zero personality-prompt overhead and zero recursion.
 */
export class WebSearchCapabilityPack implements ICapabilityPack<WebSearchAction> {
  public readonly name = 'web_search';
  public readonly discriminatorKey = 'action';

  public readonly actionPermissions: Readonly<Record<WebSearchAction, ToolPermissionSpec>> = {
    search: {
      access: 'everyone',
      rateLimit: { maxCalls: 3, windowMs: 60_000, scope: 'user' },
    },
  };

  constructor(private readonly llm: ILlmPort) {}

  isVisible(ctx: ToolExecutionContext): boolean {
    return Boolean(ctx.isOwnerGuild) && ctx.features.googleSearchEnabled === true;
  }

  buildDeclaration(): ToolDeclaration {
    return {
      name: this.name,
      description: 'Search the live web for current events, real-time facts, prices, or recent updates.',
      shortDescription: 'Search the live web for up-to-date facts.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['search'],
            description: 'Web search operation',
          },
          query: {
            type: 'string',
            description: 'Focused web search query (max 300 chars)',
          },
        },
        required: ['action', 'query'],
      },
    };
  }

  async execute(
    _action: WebSearchAction,
    args: Readonly<Record<string, unknown>>,
    ctx: ToolExecutionContext,
    signal: AbortSignal,
  ): Promise<ToolDispatchResult> {
    const rawQuery = typeof args['query'] === 'string' ? args['query'].trim() : '';
    if (!rawQuery) {
      return {
        ok: false,
        code: 'EXECUTION_ERROR',
        error: 'A search query is required.',
      };
    }

    const query = rawQuery.slice(0, MAX_QUERY_CHARS);
    const todayIso = new Date().toISOString().slice(0, 10);

    try {
      const res = await this.llm.createInteraction({
        model: MODELS.GEMMA_26B,
        systemInstruction: `${LEAN_SEARCH_SYSTEM_PROMPT} Today's UTC date is ${todayIso}.`,
        input: [{ role: 'user', parts: [{ type: 'text', text: query }] }],
        tools: [],
        enableGoogleSearch: true,
        enableUrlContext: false,
        thinkingLevel: FORCED_THINKING_LEVEL,
        maxOutputTokens: SEARCH_MAX_OUTPUT_TOKENS,
        safetySettings: getSafetySettings(ctx.isOwnerGuild),
        signal,
      });

      if (res.citations.length > 0) {
        ctx.sideEffects.extraCitations.push(...res.citations);
      }

      const summary = res.text.trim();
      return {
        ok: true,
        data: {
          query,
          summary: summary || 'No relevant web results were found.',
          sources: res.citations.slice(0, 5).map((c) => ({
            title: c.title ?? c.url,
            url: c.url,
          })),
        },
      };
    } catch (err) {
      logger.warn({ err, query }, 'Gemma web_search tool failed');
      return {
        ok: false,
        code: 'EXECUTION_ERROR',
        error: 'Web search is temporarily unavailable right now.',
      };
    }
  }
}
