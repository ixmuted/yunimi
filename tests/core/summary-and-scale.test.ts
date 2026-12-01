import { describe, expect, it, vi } from 'vitest';
import type { IDiscordActionsPort } from '../../src/core/ports/discord-actions.port.js';
import type { ILlmPort, LlmCreateParams } from '../../src/core/ports/llm.port.js';
import { RateLimiterService } from '../../src/core/quota/rate-limiter.service.js';
import {
  SummaryService,
  isYouTubeUrl,
  parseDiscordMessageLink,
} from '../../src/core/summary/summary.service.js';
import { makeMockFiles } from '../helpers/fixtures.js';

function makeMockLlm(seenCalls: LlmCreateParams[]): ILlmPort {
  return {
    createInteraction: vi.fn().mockImplementation(async (params: LlmCreateParams) => {
      seenCalls.push(params);
      return {
        interactionId: 'inter-sum-1',
        modelUsed: 'gemini-4-hydrogen',
        text: '**Overview**\nSummary output.',
        toolCalls: [],
        citations: [],
        usage: { inputTokens: 100, cachedTokens: 0, thoughtTokens: 0, outputTokens: 40 },
      };
    }),
    streamInteraction: vi.fn() as never,
    deleteInteraction: vi.fn().mockResolvedValue(undefined),
  };
}

describe('SummaryService (/summary command + summary tool) & Burst Shedding', () => {
  it('uploads Discord chat text messages (clamped max 100) as a .txt file to Gemini Files API and cleans up', async () => {
    const seen: LlmCreateParams[] = [];
    const files = makeMockFiles();
    const discord = {
      fetchRecentTextMessages: vi.fn().mockResolvedValue({
        ok: true,
        data: {
          channelName: 'general',
          messages: [
            { id: '1', authorName: 'Alice', content: 'deploying v2.1 now', timestampIso: '2026-11-29T12:00:00.000Z' },
            { id: '2', authorName: 'Bob', content: 'all tests passed', timestampIso: '2026-11-29T12:01:00.000Z' },
          ],
        },
      }),
    } as unknown as IDiscordActionsPort;

    const svc = new SummaryService(discord, makeMockLlm(seen), files);
    const res = await svc.summarizeChat({
      channelId: 'ch-1',
      callerUserId: 'u-1',
      count: 250,
      mode: 'command',
    });

    // Compact transcripts inline directly (saves Files API round-trips & works on Gemma 4)
    expect(res.ok).toBe(true);
    expect(res.uploadedAsTxtFile).toBe(false);
    expect(res.messageCount).toBe(2);
    expect(discord.fetchRecentTextMessages).toHaveBeenCalledWith('ch-1', 'u-1', 100);
    expect(files.uploadTextBuffer).not.toHaveBeenCalled();
    expect(seen[0]!.systemInstruction).toContain('neutral summarizer');

    // Large transcripts (>12K chars) upload as .txt via Gemini Files API and clean up
    const largeDiscord = {
      fetchRecentTextMessages: vi.fn().mockResolvedValue({
        ok: true,
        data: {
          channelName: 'general',
          messages: Array.from({ length: 40 }, (_, i) => ({
            id: String(i + 1),
            authorName: i % 2 === 0 ? 'Alice' : 'Bob',
            content: `long discussion message ${i + 1}: ${'x'.repeat(900)}`,
            timestampIso: '2026-11-29T12:00:00.000Z',
          })),
        },
      }),
    } as unknown as IDiscordActionsPort;
    const largeSvc = new SummaryService(largeDiscord, makeMockLlm(seen), files);
    const largeRes = await largeSvc.summarizeChat({
      channelId: 'ch-1',
      callerUserId: 'u-1',
      count: 250,
      mode: 'command',
    });
    expect(largeRes.ok).toBe(true);
    expect(largeRes.uploadedAsTxtFile).toBe(true);
    expect(files.uploadTextBuffer).toHaveBeenCalledOnce();
    expect(files.deleteFile).toHaveBeenCalledWith('files/txt-123');
  });

  it('handles Discord message links (50 above & 50 below) including when 0 messages exist above or below', async () => {
    const link = 'https://discord.com/channels/123456789012345678/234567890123456789/345678901234567890';
    expect(parseDiscordMessageLink(link)).toEqual({
      guildId: '123456789012345678',
      channelId: '234567890123456789',
      messageId: '345678901234567890',
    });

    const seen: LlmCreateParams[] = [];
    const discord = {
      fetchTextMessagesAround: vi.fn().mockResolvedValue({
        ok: true,
        data: {
          channelName: 'dev',
          targetFound: true,
          aboveCount: 0,
          belowCount: 12,
          messages: [
            { id: '345678901234567890', authorName: 'Alice', content: 'first message in channel', timestampIso: '2026-11-29T12:00:00.000Z' },
          ],
        },
      }),
    } as unknown as IDiscordActionsPort;

    const svc = new SummaryService(discord, makeMockLlm(seen), makeMockFiles());
    const res = await svc.summarizeMessageLink({
      link,
      callerUserId: 'u-1',
      mode: 'tool',
    });

    expect(res.ok).toBe(true);
    expect(res.aboveCount).toBe(0);
    expect(res.belowCount).toBe(12);
    expect(discord.fetchTextMessagesAround).toHaveBeenCalledWith(
      '123456789012345678',
      '234567890123456789',
      '345678901234567890',
      'u-1',
      50,
    );
    expect(seen[0]!.systemInstruction).toContain('weave it naturally');
  });

  it('summarizes YouTube video URLs and website URLs cleanly', async () => {
    expect(isYouTubeUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBe(true);
    expect(isYouTubeUrl('https://youtu.be/dQw4w9WgXcQ')).toBe(true);
    expect(isYouTubeUrl('https://example.com/article')).toBe(false);

    const seen: LlmCreateParams[] = [];
    const svc = new SummaryService({} as IDiscordActionsPort, makeMockLlm(seen), makeMockFiles());

    const ytRes = await svc.summarizeUrl({ url: 'https://youtu.be/dQw4w9WgXcQ', mode: 'command' });
    expect(ytRes.ok).toBe(true);
    expect(ytRes.sourceKind).toBe('youtube');
    expect(seen[0]!.input[0]!.parts[0]!.type).toBe('media');

    const webRes = await svc.summarizeUrl({ url: 'https://example.com/post', mode: 'command' });
    expect(webRes.ok).toBe(true);
    expect(webRes.sourceKind).toBe('website');
    expect(seen[1]!.enableUrlContext).toBe(true);
  });

  it('exposes non-mutating RateLimiterService.isUserLimited() for fast gateway burst shedding', () => {
    const rl = new RateLimiterService();
    expect(rl.isUserLimited('burst-user')).toBe(false);
    for (let i = 0; i < 8; i++) {
      rl.consume('burst-user', 'g-1');
    }
    expect(rl.isUserLimited('burst-user')).toBe(true);
  });
});
