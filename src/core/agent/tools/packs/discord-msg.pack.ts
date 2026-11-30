import type { IDiscordActionsPort } from '../../../ports/discord-actions.port.js';
import type { ToolDeclaration } from '../../../ports/llm.port.js';
import type {
  ICapabilityPack,
  ToolDispatchResult,
  ToolExecutionContext,
  ToolPermissionSpec,
} from '../tool.types.js';

type DiscordMsgAction = 'edit' | 'delete' | 'react' | 'ignore';

export class DiscordMsgCapabilityPack implements ICapabilityPack<DiscordMsgAction> {
  public readonly name = 'discord_msg';
  public readonly discriminatorKey = 'action';

  public readonly actionPermissions: Readonly<Record<DiscordMsgAction, ToolPermissionSpec>> = {
    edit: { access: 'author_or_admin' },
    delete: { access: 'author_or_admin' },
    react: {
      access: 'everyone',
      requiredBotPerms: ['AddReactions'],
      rateLimit: { maxCalls: 3, windowMs: 60_000, scope: 'user' },
    },
    ignore: { access: 'model_only' },
  };

  constructor(private readonly discord: IDiscordActionsPort) {}

  isVisible(ctx: ToolExecutionContext): boolean {
    return Boolean(ctx.isOwnerGuild);
  }

  buildDeclaration(): ToolDeclaration {
    return {
      name: this.name,
      description: 'Edit/delete bot messages, add reactions, or silently ignore spam.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['edit', 'delete', 'react', 'ignore'],
            description: 'Message control op',
          },
          msg_id: {
            type: 'string',
            description: 'Target message ID (optional; defaults to last bot msg or current msg)',
          },
          text: {
            type: 'string',
            description: 'Replacement content (edit)',
          },
          emoji: {
            type: 'string',
            description: 'Unicode or custom emoji (react)',
          },
        },
        required: ['action'],
      },
    };
  }

  async execute(
    action: DiscordMsgAction,
    args: Readonly<Record<string, unknown>>,
    ctx: ToolExecutionContext,
  ): Promise<ToolDispatchResult> {
    switch (action) {
      case 'ignore': {
        ctx.sideEffects.abortReply = true;
        return { ok: true, data: { ignored: true } };
      }

      case 'react': {
        const emoji = String(args['emoji'] ?? '').trim();
        if (!emoji) {
          return { ok: false, code: 'EXECUTION_ERROR', error: 'emoji is required for react.' };
        }
        const msgId =
          (typeof args['msg_id'] === 'string' && args['msg_id'].trim()) ||
          ctx.currentMessage.messageId;
        const res = await this.discord.addReaction(ctx.channelId, msgId, emoji);
        return res.ok
          ? { ok: true, data: res.data }
          : { ok: false, code: 'EXECUTION_ERROR', error: res.error };
      }

      case 'edit':
      case 'delete': {
        const isAdmin = ctx.callerPermissions.has('Administrator');
        const lastBot = ctx.getLastBotMessage(ctx.channelId);
        const requestedId =
          (typeof args['msg_id'] === 'string' && args['msg_id'].trim()) ||
          ctx.currentMessage.replyContext?.messageId ||
          lastBot?.messageId;

        if (!requestedId) {
          return {
            ok: false,
            code: 'EXECUTION_ERROR',
            error: 'No recent bot message found to modify.',
          };
        }

        // Strict author_or_admin verification
        if (!isAdmin) {
          const isOriginalRequester =
            lastBot !== undefined &&
            lastBot.messageId === requestedId &&
            lastBot.requesterUserId === ctx.userId;
          if (!isOriginalRequester) {
            return {
              ok: false,
              code: 'PERMISSION_DENIED',
              error: 'Permission denied: only the original requester or a server admin can modify this bot message.',
            };
          }
        }

        if (action === 'delete') {
          const res = await this.discord.deleteBotMessage(ctx.channelId, requestedId);
          if (!res.ok) return { ok: false, code: 'EXECUTION_ERROR', error: res.error };
          ctx.sideEffects.abortReply = true;
          return { ok: true, data: { deleted: true, messageId: requestedId } };
        }

        const newContent = String(args['text'] ?? '').trim();
        if (!newContent) {
          return { ok: false, code: 'EXECUTION_ERROR', error: 'text is required for edit.' };
        }
        const res = await this.discord.editBotMessage(ctx.channelId, requestedId, newContent);
        return res.ok
          ? { ok: true, data: res.data }
          : { ok: false, code: 'EXECUTION_ERROR', error: res.error };
      }
    }
  }
}
