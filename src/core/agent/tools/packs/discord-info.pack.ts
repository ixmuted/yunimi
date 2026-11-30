import type { IDiscordActionsPort } from '../../../ports/discord-actions.port.js';
import type { ToolDeclaration } from '../../../ports/llm.port.js';
import type {
  ICapabilityPack,
  ToolDispatchResult,
  ToolExecutionContext,
  ToolPermissionSpec,
} from '../tool.types.js';

type DiscordInfoAction = 'user' | 'server' | 'channel' | 'emojis' | 'stickers';

export class DiscordInfoCapabilityPack implements ICapabilityPack<DiscordInfoAction> {
  public readonly name = 'discord_info';
  public readonly discriminatorKey = 'action';

  public readonly actionPermissions: Readonly<Record<DiscordInfoAction, ToolPermissionSpec>> = {
    user: { access: 'everyone', guildOnly: true },
    server: { access: 'everyone', guildOnly: true },
    channel: {
      access: 'everyone',
      guildOnly: true,
      requiredBotPerms: ['ViewChannel'],
    },
    emojis: { access: 'everyone', guildOnly: true },
    stickers: { access: 'everyone', guildOnly: true },
  };

  constructor(private readonly discord: IDiscordActionsPort) {}

  /** Dynamically omitted (0 schema tokens) in DMs. */
  isVisible(ctx: ToolExecutionContext): boolean {
    return Boolean(ctx.isOwnerGuild) && !ctx.isDm && Boolean(ctx.guildId);
  }

  buildDeclaration(): ToolDeclaration {
    return {
      name: this.name,
      description: 'Inspect server users, guild info, channels, custom emojis, or stickers.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['user', 'server', 'channel', 'emojis', 'stickers'],
            description: 'Lookup op',
          },
          target_id: {
            type: 'string',
            description: 'User ID (user), channel ID (channel), or sticker ID to send (stickers)',
          },
        },
        required: ['action'],
      },
    };
  }

  async execute(
    action: DiscordInfoAction,
    args: Readonly<Record<string, unknown>>,
    ctx: ToolExecutionContext,
  ): Promise<ToolDispatchResult> {
    const guildId = ctx.guildId;
    if (!guildId) {
      return { ok: false, code: 'SCOPE_DENIED', error: 'This lookup requires a server context.' };
    }

    switch (action) {
      case 'user': {
        const targetId =
          (typeof args['target_id'] === 'string' && args['target_id'].trim()) || ctx.userId;
        const res = await this.discord.getUserProfile(guildId, targetId);
        return res.ok
          ? { ok: true, data: { ...res.data } }
          : { ok: false, code: 'EXECUTION_ERROR', error: res.error };
      }

      case 'server': {
        const res = await this.discord.getServerInfo(guildId);
        return res.ok
          ? { ok: true, data: { ...res.data } }
          : { ok: false, code: 'EXECUTION_ERROR', error: res.error };
      }

      case 'channel': {
        const targetChannelId =
          (typeof args['target_id'] === 'string' && args['target_id'].trim()) || ctx.channelId;
        // Adapter enforces BOTH caller and bot ViewChannel permissions
        const res = await this.discord.getChannelInfo(targetChannelId, ctx.userId);
        return res.ok
          ? { ok: true, data: { ...res.data } }
          : { ok: false, code: 'PERMISSION_DENIED', error: res.error };
      }

      case 'emojis': {
        const res = await this.discord.listServerEmojis(guildId);
        return res.ok
          ? { ok: true, data: res.data }
          : { ok: false, code: 'EXECUTION_ERROR', error: res.error };
      }

      case 'stickers': {
        const res = await this.discord.listServerStickers(guildId);
        if (!res.ok) return { ok: false, code: 'EXECUTION_ERROR', error: res.error };

        const requestedStickerId =
          typeof args['target_id'] === 'string' ? args['target_id'].trim() : '';
        if (requestedStickerId) {
          const match = res.data.stickers.find((s) => s.id === requestedStickerId);
          if (match) {
            ctx.sideEffects.pendingStickers.push(match.id);
            return { ok: true, data: { queuedStickerId: match.id, name: match.name } };
          }
        }
        return { ok: true, data: res.data };
      }
    }
  }
}
