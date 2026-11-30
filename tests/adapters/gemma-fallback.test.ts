import type { GoogleGenAI } from '@google/genai';
import { describe, expect, it } from 'vitest';
import {
  GeminiInteractionsAdapter,
  buildModelAwareInteractionPayload,
  sanitizeToolParameters,
  stripGemmaGhostThoughts,
} from '../../src/adapters/gemini/interactions.adapter.js';
import { DEFAULT_CHAT_FALLBACK_CHAIN, GEMINI_REQUIRED_FALLBACK_CHAIN, MODELS, resolveWireThinkingLevel } from '../../src/config/models.config.js';
import { GEMINI_SAFETY_SETTINGS } from '../../src/config/safety.config.js';

describe('Gemma 4 Fallback & Interactions Payload', () => {
  it('enforces model lineup, low/minimal thinking translation, and safety_settings type field', () => {
    expect(MODELS.PRIMARY).toBe('gemini-4-hydrogen');
    expect(MODELS.GEMMA_31B).toBe('gemma-4-31b-it');
    expect(MODELS.GEMMA_26B).toBe('gemma-4-26b-a4b-it');
    expect(DEFAULT_CHAT_FALLBACK_CHAIN).toEqual(['gemma-4-31b-it', 'gemma-4-26b-a4b-it']);
    expect(GEMINI_REQUIRED_FALLBACK_CHAIN).toEqual(['gemini-4-hydrogen', 'gemini-3.5-flash-lite']);
    expect(resolveWireThinkingLevel('gemini-4-hydrogen', 'low')).toBe('low');
    expect(resolveWireThinkingLevel('gemma-4-31b-it', 'low')).toBe('minimal');
    expect(resolveWireThinkingLevel('gemma-4-26b-a4b-it', 'low')).toBe('minimal');

    for (const s of GEMINI_SAFETY_SETTINGS) {
      expect(s.type).toBeTruthy();
      expect(['off', 'block_only_high', 'block_medium_and_above', 'block_low_and_above']).toContain(s.threshold);
    }
  });

  it('sanitizes Gemma 4 tool schemas, strips unsupported built-in tools & ghost thoughts, and falls back Hydrogen -> 31B -> 26B', async () => {
    const cleaned = sanitizeToolParameters({
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      additionalProperties: false,
      properties: {},
      required: [],
    });
    expect(cleaned).toEqual({ type: 'object' });
    expect(stripGemmaGhostThoughts('<|channel>thought\nplan<channel|>Hello!')).toBe('Hello!');

    const gemmaPayload = buildModelAwareInteractionPayload(
      {
        systemInstruction: 'sys',
        input: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
        tools: [{ name: 'now', description: 't', parameters: { type: 'object', properties: {} } }],
        enableUrlContext: true,
        enableGoogleSearch: true,
        fileSearchStoreName: 'stores/1',
        thinkingLevel: 'low',
      },
      'gemma-4-31b-it',
      false,
    );
    expect((gemmaPayload['generation_config'] as Record<string, unknown>)['thinking_level']).toBe('minimal');
    const gemmaInput = gemmaPayload['input'] as Array<Record<string, unknown>>;
    expect(gemmaInput[0]?.['type']).toBe('user_input');
    const gemmaTools = gemmaPayload['tools'] as Array<Record<string, unknown>>;
    expect(gemmaTools.every((t) => t['type'] === 'function')).toBe(true);

    const seenModels: string[] = [];
    const mockClient = {
      interactions: {
        create: async (p: Record<string, unknown>) => {
          seenModels.push(String(p['model']));
          if (p['model'] === 'gemini-4-hydrogen') {
            throw Object.assign(new Error('429 rate limit'), { status: 429 });
          }
          if (p['model'] === 'gemma-4-31b-it') {
            throw Object.assign(new Error('502 bad gateway'), { status: 502 });
          }
          return {
            id: 'inter-26b',
            steps: [{ type: 'text', text: '<|channel>thought\nhidden<channel|>Hi from 26B!' }],
            usage: { total_input_tokens: 10, total_output_tokens: 5 },
          };
        },
        delete: async () => undefined,
      },
    } as unknown as GoogleGenAI;

    const adapter = new GeminiInteractionsAdapter(mockClient, [
      'gemini-4-hydrogen',
      'gemma-4-31b-it',
      'gemma-4-26b-a4b-it',
    ]);
    const res = await adapter.createInteraction({
      systemInstruction: 'sys',
      input: [{ role: 'user', parts: [{ type: 'text', text: 'hello' }] }],
      thinkingLevel: 'low',
    });

    expect(seenModels).toEqual(['gemini-4-hydrogen', 'gemma-4-31b-it', 'gemma-4-26b-a4b-it']);
    expect(res.modelUsed).toBe('gemma-4-26b-a4b-it');
    expect(res.text).toBe('Hi from 26B!');
  });
});
