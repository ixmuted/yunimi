import type { ToolDeclaration } from '../../../ports/llm.port.js';
import {
  parseDiscordMessageLink,
  type SummaryService,
} from '../../../summary/summary.service.js';
import type {
  ICapabilityPack,
  ToolDispatchResult,
  ToolExecutionContext,
  ToolPermissionSpec,
} from '../tool.types.js';

type SummaryAction = 'chat' | 'url';

/**
 * Consolidated `summary` capability pack (mode: 'tool'):
 * Returns a grounded factual digest so Yunimi weaves it naturally into her own reply.
 * - `chat`: summarizes last X (1..100) text-only messages in the current channel via .txt upload.
 * - `url`: summarizes a Discord message link (50 above + 50 below), YouTube video, or website URL.
 */
export class SummaryCapabilityPack implements ICapabilityPack<SummaryAction> {
  public readonly name = 'summary';
  public readonly discriminatorKey = 'action';

  public readonly actionPermissions: Readonly<Record<SummaryAction, ToolPermissionSpec>> = {
    chat: {
      access: 'everyone',
      rateLimit: { maxCalls: 2, windowMs: 60_000, scope: 'user' },
    },
    url: {
      access: 'everyone',
      rateLimit: { maxCalls: 2, windowMs: 60_000, scope: 'user' },
    },
  };

  constructor(private readonly summaryService: SummaryService) {}

  isVisible(ctx: ToolExecutionContext): boolean {
    return Boolean(ctx.isOwnerGuild);
  }

  buildDeclaration(): ToolDeclaration {
    return {
      name: this.name,
      description:
        'Summarize recent Discord chat messages (up to 100), a Discord message link (50 above & below), a YouTube video, or a website URL.',
      shortDescription: 'Summarize Discord chats, message links, YouTube videos, or web URLs.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['chat', 'url'],
            description: 'chat (recent messages here) or url (Discord message link, YouTube, or website)',
          },
          count: {
            type: 'integer',
            description: 'Number of recent text messages to summarize (1-100, default 30)',
          },
          url: {
            type: 'string',
            description: 'Discord message link, YouTube video URL, or website URL',
          },
          focus: {
            type: 'string',
            description: 'Optional topic or question to focus the summary on',
          },
        },
        required: ['action'],
      },
    };
  }

  async execute(
    action: SummaryAction,
    args: Readonly<Record<string, unknown>>,
    ctx: ToolExecutionContext,
  ): Promise<ToolDispatchResult> {
    const focus = typeof args['focus'] === 'string' ? args['focus'].trim() : undefined;

    if (action === 'chat') {
      const count = Number.isFinite(Number(args['count'])) ? Number(args['count']) : 30;
      const res = await this.summaryService.summarizeChat({
        channelId: ctx.channelId,
        callerUserId: ctx.userId,
        count,
        focus,
        mode: 'tool',
      });
      if (!res.ok) {
        return { ok: false, code: 'EXECUTION_ERROR', error: res.error ?? 'Failed to summarize chat.' };
      }
      return {
        ok: true,
        data: {
          sourceKind: res.sourceKind,
          messageCount: res.messageCount,
          uploadedAsTxtFile: res.uploadedAsTxtFile,
          digest: res.summary,
        },
      };
    }

    const url = typeof args['url'] === 'string' ? args['url'].trim() : '';
    if (!url) {
      return { ok: false, code: 'EXECUTION_ERROR', error: 'url is required for summary.url.' };
    }

    const res = parseDiscordMessageLink(url)
      ? await this.summaryService.summarizeMessageLink({
          link: url,
          callerUserId: ctx.userId,
          focus,
          mode: 'tool',
        })
      : await this.summaryService.summarizeUrl({
          url,
          focus,
          mode: 'tool',
        });

    if (!res.ok) {
      return { ok: false, code: 'EXECUTION_ERROR', error: res.error ?? 'Failed to summarize URL.' };
    }

    return {
      ok: true,
      data: {
        sourceKind: res.sourceKind,
        messageCount: res.messageCount,
        aboveCount: res.aboveCount,
        belowCount: res.belowCount,
        uploadedAsTxtFile: res.uploadedAsTxtFile,
        digest: res.summary,
      },
    };
  }
}
