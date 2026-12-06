import { randomUUID } from 'node:crypto';
import {
  DEFAULT_GROQ_FAST_CHAIN,
  FAST_MODE_MAX_OUTPUT_TOKENS,
  MODELS,
  type GroqModelId,
  type ModelId,
} from '../../config/models.config.js';
import type {
  ILlmPort,
  LlmCreateParams,
  LlmInteractionResult,
  LlmStreamEvent,
  LlmTurnMessage,
  LlmUsage,
} from '../../core/ports/llm.port.js';
import { logger } from '../../shared/logger.js';

export class GroqExhaustedError extends Error {
  constructor(message: string, public override readonly cause?: unknown) {
    super(message);
    this.name = 'GroqExhaustedError';
  }
}

const GROQ_CHAT_COMPLETIONS_URL = 'https://api.groq.com/openai/v1/chat/completions';
const DEFAULT_COOLDOWN_MS = 60_000;
const AUTH_QUARANTINE_MS = 6 * 60 * 60_000;

interface GroqChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

interface GroqUsagePayload {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: {
    cached_tokens?: number;
  };
}

interface GroqCompletionChunk {
  id?: string;
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning?: string | null;
    };
    message?: {
      content?: string | null;
    };
    finish_reason?: string | null;
  }>;
  usage?: GroqUsagePayload;
  x_groq?: {
    usage?: GroqUsagePayload;
  };
}

export interface GroqAdapterOptions {
  apiKeys: readonly string[];
  models?: readonly GroqModelId[];
  fallbackLlm?: ILlmPort;
  endpointUrl?: string;
  fetchImpl?: typeof fetch;
}

export function serializeTurnsForGroq(
  systemInstruction: string,
  turns: readonly LlmTurnMessage[],
): GroqChatMessage[] {
  const messages: GroqChatMessage[] = [];
  if (systemInstruction.trim().length > 0) {
    messages.push({ role: 'system', content: systemInstruction });
  }

  for (const turn of turns) {
    const text = turn.parts
      .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
      .map((p) => p.text)
      .join('\n')
      .trim();
    if (!text) continue;

    messages.push({
      role: turn.role === 'model' ? 'assistant' : 'user',
      content: text,
    });
  }

  return messages;
}

function parseRetryAfterMs(header: string | null): number {
  if (!header) return DEFAULT_COOLDOWN_MS;
  const seconds = Number(header.trim());
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(Math.ceil(seconds * 1_000), 10 * 60_000);
  }
  const dateMs = Date.parse(header);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    if (delta > 0) return Math.min(delta, 10 * 60_000);
  }
  return DEFAULT_COOLDOWN_MS;
}

function toLlmUsage(raw?: GroqUsagePayload): LlmUsage {
  return {
    inputTokens: raw?.prompt_tokens ?? 0,
    cachedTokens: raw?.prompt_tokens_details?.cached_tokens ?? 0,
    thoughtTokens: 0,
    outputTokens: raw?.completion_tokens ?? 0,
  };
}

function buildGroqRequestBody(
  model: GroqModelId,
  params: LlmCreateParams,
  stream: boolean,
): Record<string, unknown> {
  const turns = params.statelessFallbackInput ?? params.input;
  const body: Record<string, unknown> = {
    model,
    messages: serializeTurnsForGroq(params.systemInstruction, turns),
    max_completion_tokens: Math.min(
      params.maxOutputTokens ?? FAST_MODE_MAX_OUTPUT_TOKENS,
      FAST_MODE_MAX_OUTPUT_TOKENS,
    ),
    stream,
  };

  if (stream) {
    body.stream_options = { include_usage: true };
  }

  // Keep reasoning minimal/off for fast low-latency replies
  if (model === MODELS.GROQ_GPT_OSS_20B || model === MODELS.GROQ_GPT_OSS_120B) {
    body.reasoning_effort = 'low';
    body.include_reasoning = false;
  } else if (model === MODELS.GROQ_QWEN_27B) {
    body.reasoning_effort = 'none';
  }

  return body;
}

/**
 * OpenAI-compatible Groq Chat Completions adapter implementing ILlmPort.
 * Designed for Fast Mode (text-only, low-latency, zero extra SDK dependencies)
 * with automatic per-model 429 cooldowns, multi-key rotation, and seamless fallback
 * to the primary Gemini/Gemma adapter when Groq is unconfigured or rate-limited.
 */
export class GroqAdapter implements ILlmPort {
  private readonly apiKeys: readonly string[];
  private readonly models: readonly GroqModelId[];
  private readonly fallbackLlm?: ILlmPort;
  private readonly endpointUrl: string;
  private readonly fetchImpl: typeof fetch;
  /** Cooldown map keyed by `${keyIndex}:${model}` or `key:${keyIndex}` -> epoch ms. */
  private readonly cooldowns = new Map<string, number>();

  constructor(options: GroqAdapterOptions) {
    this.apiKeys = options.apiKeys.filter((k) => k.trim().length > 0);
    this.models =
      options.models && options.models.length > 0 ? options.models : DEFAULT_GROQ_FAST_CHAIN;
    this.fallbackLlm = options.fallbackLlm;
    this.endpointUrl = options.endpointUrl ?? GROQ_CHAT_COMPLETIONS_URL;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  get isConfigured(): boolean {
    return this.apiKeys.length > 0;
  }

  private isCoolingDown(bucket: string, now: number): boolean {
    const until = this.cooldowns.get(bucket);
    if (!until) return false;
    if (until <= now) {
      this.cooldowns.delete(bucket);
      return false;
    }
    return true;
  }

  private setCooldown(bucket: string, ms: number): void {
    this.cooldowns.set(bucket, Date.now() + ms);
  }

  private getCandidates(
    customApiKey?: string,
  ): Array<{ keyIndex: number; apiKey: string; model: GroqModelId }> {
    const custom = customApiKey?.trim();
    if (custom) {
      return this.models.map((model) => ({ keyIndex: -1, apiKey: custom, model }));
    }

    const now = Date.now();
    const candidates: Array<{ keyIndex: number; apiKey: string; model: GroqModelId }> = [];

    for (let k = 0; k < this.apiKeys.length; k++) {
      if (this.isCoolingDown(`key:${k}`, now)) continue;
      for (const model of this.models) {
        if (this.isCoolingDown(`${k}:${model}`, now)) continue;
        candidates.push({ keyIndex: k, apiKey: this.apiKeys[k]!, model });
      }
    }

    return candidates;
  }

  async createInteraction(params: LlmCreateParams): Promise<LlmInteractionResult> {
    const candidates = this.getCandidates(params.customApiKey);
    let lastError: unknown;

    for (const candidate of candidates) {
      try {
        const res = await this.fetchImpl(this.endpointUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${candidate.apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(buildGroqRequestBody(candidate.model, params, false)),
          signal: params.signal,
        });

        if (!res.ok) {
          this.handleHttpFailure(res.status, res.headers, candidate);
          lastError = new Error(`Groq HTTP ${res.status}`);
          continue;
        }

        const data = (await res.json()) as GroqCompletionChunk;
        const choice = data.choices?.[0];
        const text = choice?.message?.content ?? '';
        if (text.trim().length === 0) {
          logger.warn(
            { model: candidate.model, finishReason: choice?.finish_reason },
            'Groq non-streaming response returned empty content; trying next candidate',
          );
          lastError = new Error(`Groq empty content from ${candidate.model}`);
          continue;
        }
        return {
          interactionId: data.id ?? `groq_${randomUUID()}`,
          modelUsed: candidate.model,
          text,
          toolCalls: [],
          citations: [],
          usage: toLlmUsage(data.usage ?? data.x_groq?.usage),
          finishReason: choice?.finish_reason ?? undefined,
        };
      } catch (err) {
        if (params.signal?.aborted) throw err;
        lastError = err;
        logger.warn({ err, model: candidate.model }, 'Groq non-streaming call failed; trying next candidate');
      }
    }

    if (this.fallbackLlm) {
      logger.warn({ err: lastError }, 'Groq unavailable or rate-limited; falling back to primary LLM');
      return this.fallbackLlm.createInteraction(params);
    }

    throw new GroqExhaustedError('All Groq fast models failed or no Groq API key is configured', lastError);
  }

  async *streamInteraction(params: LlmCreateParams): AsyncIterable<LlmStreamEvent> {
    const candidates = this.getCandidates(params.customApiKey);
    let lastError: unknown;

    for (const candidate of candidates) {
      let emittedAnyText = false;
      try {
        const res = await this.fetchImpl(this.endpointUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${candidate.apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(buildGroqRequestBody(candidate.model, params, true)),
          signal: params.signal,
        });

        if (!res.ok) {
          this.handleHttpFailure(res.status, res.headers, candidate);
          lastError = new Error(`Groq HTTP ${res.status}`);
          continue;
        }

        if (!res.body) {
          lastError = new Error('Groq streaming response had no body');
          continue;
        }

        let interactionId = `groq_${randomUUID()}`;
        let accumulatedText = '';
        let finishReason: string | undefined;
        let usage: LlmUsage = { inputTokens: 0, cachedTokens: 0, thoughtTokens: 0, outputTokens: 0 };

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });

            const lines = buffer.split('\n');
            buffer = lines.pop() ?? '';

            for (const rawLine of lines) {
              const line = rawLine.trim();
              if (!line || !line.startsWith('data:')) continue;
              const payload = line.slice(5).trim();
              if (payload === '[DONE]') continue;

              let chunk: GroqCompletionChunk;
              try {
                chunk = JSON.parse(payload) as GroqCompletionChunk;
              } catch {
                continue;
              }

              if (chunk.id) interactionId = chunk.id;
              const choice = chunk.choices?.[0];
              if (choice?.finish_reason) finishReason = choice.finish_reason;
              const delta = choice?.delta?.content;
              if (delta) {
                emittedAnyText = true;
                accumulatedText += delta;
                yield { type: 'text_delta', text: delta };
              }
              const rawUsage = chunk.usage ?? chunk.x_groq?.usage;
              if (rawUsage) {
                usage = toLlmUsage(rawUsage);
              }
            }
          }
        } finally {
          reader.releaseLock();
        }

        if (accumulatedText.trim().length === 0) {
          logger.warn(
            { model: candidate.model, finishReason, outputTokens: usage.outputTokens },
            'Groq stream completed with empty content; trying next candidate',
          );
          lastError = new Error(`Groq empty stream content from ${candidate.model}`);
          continue;
        }

        yield {
          type: 'completed',
          result: {
            interactionId,
            modelUsed: candidate.model as ModelId,
            text: accumulatedText,
            toolCalls: [],
            citations: [],
            usage,
            finishReason,
          },
        };
        return;
      } catch (err) {
        if (params.signal?.aborted || emittedAnyText) throw err;
        lastError = err;
        logger.warn({ err, model: candidate.model }, 'Groq stream failed before output; trying next candidate');
      }
    }

    if (this.fallbackLlm) {
      logger.warn({ err: lastError }, 'Groq stream unavailable or rate-limited; falling back to primary LLM');
      yield* this.fallbackLlm.streamInteraction(params);
      return;
    }

    throw new GroqExhaustedError('All Groq fast models failed or no Groq API key is configured', lastError);
  }

  async deleteInteraction(_interactionId: string): Promise<void> {
    // Groq Chat Completions is stateless; nothing to delete server-side.
  }

  private handleHttpFailure(
    status: number,
    headers: Headers,
    candidate: { keyIndex: number; model: GroqModelId },
  ): void {
    if (candidate.keyIndex < 0) {
      logger.warn({ status, model: candidate.model }, 'Custom Groq API key request failed');
      return;
    }
    if (status === 401 || status === 403) {
      this.setCooldown(`key:${candidate.keyIndex}`, AUTH_QUARANTINE_MS);
      logger.error({ status, keyIndex: candidate.keyIndex }, 'Groq API key unauthorized; quarantined');
      return;
    }
    if (status === 429 || status === 498) {
      const retryMs = parseRetryAfterMs(headers.get('retry-after'));
      this.setCooldown(`${candidate.keyIndex}:${candidate.model}`, retryMs);
      logger.warn(
        { status, model: candidate.model, retryMs },
        'Groq model rate-limited; cooling down and trying next candidate',
      );
      return;
    }
    logger.warn({ status, model: candidate.model }, 'Groq HTTP error; trying next candidate');
  }
}
