import { LIMITS } from '../../../../config/limits.config.js';
import type { ToolDeclaration } from '../../../ports/llm.port.js';
import type { IMediaSearchPort } from '../../../ports/media-search.port.js';
import type { DailyQuotaService } from '../../../quota/daily-quota.service.js';
import type {
  ICapabilityPack,
  ToolDispatchResult,
  ToolExecutionContext,
  ToolPermissionSpec,
} from '../tool.types.js';

type MediaFindKind = 'gif' | 'sticker' | 'meme';

export class MediaFindCapabilityPack implements ICapabilityPack<MediaFindKind> {
  public readonly name = 'media_find';
  public readonly discriminatorKey = 'kind';

  public readonly actionPermissions: Readonly<Record<MediaFindKind, ToolPermissionSpec>> = {
    gif: {
      access: 'everyone',
      requiredBotPerms: ['EmbedLinks'],
      rateLimit: { maxCalls: 3, windowMs: 60_000, scope: 'user' },
    },
    sticker: {
      access: 'everyone',
      requiredBotPerms: ['EmbedLinks'],
      rateLimit: { maxCalls: 3, windowMs: 60_000, scope: 'user' },
    },
    meme: {
      access: 'everyone',
      requiredBotPerms: ['EmbedLinks'],
      rateLimit: { maxCalls: 3, windowMs: 60_000, scope: 'user' },
    },
  };

  constructor(
    private readonly mediaSearch: IMediaSearchPort,
    private readonly quotaService?: DailyQuotaService,
  ) {}

  isVisible(ctx: ToolExecutionContext): boolean {
    return Boolean(ctx.isOwnerGuild);
  }

  /** Dynamically narrows kind enum to ["meme"] if GIPHY_API_KEY is unset. */
  buildDeclaration(ctx: ToolExecutionContext): ToolDeclaration {
    const kinds: MediaFindKind[] =
      ctx.features.giphyEnabled && this.mediaSearch.isGiphyConfigured()
        ? ['gif', 'sticker', 'meme']
        : ['meme'];

    return {
      name: this.name,
      description: 'Find SFW GIFs, stickers, or memes to attach to the reply.',
      parameters: {
        type: 'object',
        properties: {
          kind: {
            type: 'string',
            enum: kinds,
            description: 'Media type',
          },
          query: {
            type: 'string',
            description: 'Search terms (gif/sticker) or optional subreddit (meme)',
          },
        },
        required: ['kind'],
      },
    };
  }

  async execute(
    kind: MediaFindKind,
    args: Readonly<Record<string, unknown>>,
    ctx: ToolExecutionContext,
    signal: AbortSignal,
  ): Promise<ToolDispatchResult> {
    if (!ctx.isOwnerGuild || !ctx.guildId) {
      return { ok: false, code: 'SCOPE_DENIED', error: 'GIFs and memes are only available on Owner Servers.' };
    }

    if (this.quotaService) {
      const mediaQuota = await this.quotaService.checkAndConsumeMedia(
        ctx.guildId,
        LIMITS.QUOTA.OWNER_MEDIA_DAILY_LIMIT,
      );
      if (!mediaQuota.allowed) {
        return {
          ok: false,
          code: 'RATE_LIMITED',
          error: `Daily GIF & meme limit (${mediaQuota.limit.toLocaleString('en-US')}) reached. Resets in ${mediaQuota.resetCountdown}.`,
        };
      }
    }

    const query = typeof args['query'] === 'string' ? args['query'].trim() : '';

    if (kind === 'gif' || kind === 'sticker') {
      if (!query) {
        return { ok: false, code: 'EXECUTION_ERROR', error: `query is required for ${kind}.` };
      }
      const res =
        kind === 'gif'
          ? await this.mediaSearch.searchGif(query, signal)
          : await this.mediaSearch.searchSticker(query, signal);
      if (!res.ok) return { ok: false, code: 'EXECUTION_ERROR', error: res.error };

      // Zero base64 RAM buffering: push clean URL into request-scoped collector
      ctx.sideEffects.pendingGifs.push({ url: res.data.url, title: res.data.title });
      return { ok: true, data: { queued: true, kind, title: res.data.title } };
    }

    const res = await this.mediaSearch.fetchMeme(query || undefined, signal);
    if (!res.ok) return { ok: false, code: 'EXECUTION_ERROR', error: res.error };

    ctx.sideEffects.pendingMemes.push({
      url: res.data.url,
      title: res.data.title,
      subreddit: res.data.subreddit,
      postLink: res.data.postLink,
    });
    return {
      ok: true,
      data: { queued: true, kind: 'meme', title: res.data.title, subreddit: res.data.subreddit },
    };
  }
}
