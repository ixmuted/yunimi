import type {
  AutoArchiveMinutes,
  IDiscordActionsPort,
} from '../../../ports/discord-actions.port.js';
import type { ToolDeclaration } from '../../../ports/llm.port.js';
import type {
  ICapabilityPack,
  ToolDispatchResult,
  ToolExecutionContext,
  ToolPermissionSpec,
} from '../tool.types.js';

type DiscordModAction = 'pin' | 'thread' | 'send_channel' | 'send_dm' | 'poll';

const VALID_ARCHIVE_MINS = new Set<number>([60, 1440, 4320, 10080]);

export class DiscordModCapabilityPack implements ICapabilityPack<DiscordModAction> {
  public readonly name = 'discord_mod';
  public readonly discriminatorKey = 'action';

  public readonly actionPermissions: Readonly<Record<DiscordModAction, ToolPermissionSpec>> = {
    pin: {
      access: 'admin_only',
      guildOnly: true,
      modOverrideFlag: 'allowModPin',
      requiredUserPerms: ['ManageMessages'],
      requiredBotPerms: ['ManageMessages'],
    },
    thread: {
      access: 'admin_only',
      guildOnly: true,
      requiredBotPerms: ['CreatePublicThreads', 'SendMessagesInThreads', 'ManageThreads'],
    },
    send_channel: {
      access: 'admin_only',
      guildOnly: true,
      requiredUserPerms: ['ManageGuild'],
      requiredBotPerms: ['SendMessages'],
    },
    send_dm: {
      access: 'admin_only',
      guildOnly: true,
      rateLimit: {
        maxCalls: 1,
        windowMs: 5 * 60_000,
        scope: 'target',
        targetArgKey: 'target_id',
      },
    },
    poll: {
      access: 'mod_or_admin',
      guildOnly: true,
      requiredUserPerms: ['ManageMessages'],
      requiredBotPerms: ['SendPolls', 'SendMessages'],
      rateLimit: {
        maxCalls: 1,
        windowMs: 5 * 60_000,
        scope: 'channel',
      },
    },
  };

  constructor(private readonly discord: IDiscordActionsPort) {}

  /** Dynamically omitted (0 schema tokens) for non-admins/non-mods and DMs. */
  isVisible(ctx: ToolExecutionContext): boolean {
    if (ctx.isDm || !ctx.guildId) return false;
    return (
      ctx.callerPermissions.has('Administrator') ||
      ctx.callerPermissions.has('ManageMessages')
    );
  }

  buildDeclaration(ctx: ToolExecutionContext): ToolDeclaration {
    const isAdmin = ctx.callerPermissions.has('Administrator');
    const actions: DiscordModAction[] = isAdmin
      ? ['pin', 'thread', 'send_channel', 'send_dm', 'poll']
      : ctx.features.serverPolicy.allowModPin
        ? ['pin', 'poll']
        : ['poll'];

    return {
      name: this.name,
      description: 'Admin/mod Discord actions: pin, thread, channel/DM message, poll.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: actions,
            description: 'Moderation action',
          },
          target_id: {
            type: 'string',
            description: 'Message ID (pin/thread), channel ID (send_channel), or user ID (send_dm)',
          },
          title: {
            type: 'string',
            description: 'Thread name or poll question',
          },
          text: {
            type: 'string',
            description: 'Message or forum starter content',
          },
          options: {
            type: 'array',
            items: { type: 'string' },
            description: '2-10 poll choices (<= 55 chars each)',
          },
          hours: {
            type: 'integer',
            description: 'Poll duration hours (1-168) or thread auto-archive mins (60/1440/4320/10080)',
          },
          multi: {
            type: 'boolean',
            description: 'Allow multi-select poll',
          },
        },
        required: ['action'],
      },
    };
  }

  async execute(
    action: DiscordModAction,
    args: Readonly<Record<string, unknown>>,
    ctx: ToolExecutionContext,
  ): Promise<ToolDispatchResult> {
    switch (action) {
      case 'pin': {
        const msgId =
          (typeof args['target_id'] === 'string' && args['target_id'].trim()) ||
          ctx.currentMessage.replyContext?.messageId ||
          ctx.currentMessage.messageId;
        const res = await this.discord.pinMessage(ctx.channelId, msgId);
        return res.ok
          ? { ok: true, data: res.data }
          : { ok: false, code: 'EXECUTION_ERROR', error: res.error };
      }

      case 'thread': {
        const name = String(args['title'] ?? '').trim();
        if (!name) {
          return { ok: false, code: 'EXECUTION_ERROR', error: 'title is required for thread.' };
        }
        const rawArchive = Number(args['hours']);
        const autoArchiveDuration: AutoArchiveMinutes = VALID_ARCHIVE_MINS.has(rawArchive)
          ? (rawArchive as AutoArchiveMinutes)
          : 1440;
        const startMessageId =
          (typeof args['target_id'] === 'string' && args['target_id'].trim()) ||
          ctx.currentMessage.replyContext?.messageId;

        const res = await this.discord.createThread(ctx.channelId, {
          name,
          startMessageId,
          autoArchiveDuration,
          starterContent: typeof args['text'] === 'string' ? args['text'] : undefined,
        });
        return res.ok
          ? { ok: true, data: res.data }
          : { ok: false, code: 'EXECUTION_ERROR', error: res.error };
      }

      case 'send_channel': {
        const channelId = String(args['target_id'] ?? '').trim();
        const text = String(args['text'] ?? '').trim();
        if (!channelId || !text || !ctx.guildId) {
          return {
            ok: false,
            code: 'EXECUTION_ERROR',
            error: 'target_id (channel ID) and text are required.',
          };
        }
        const res = await this.discord.sendChannelMessage(
          ctx.guildId,
          channelId,
          text,
          ctx.allowedChannels,
        );
        return res.ok
          ? { ok: true, data: res.data }
          : { ok: false, code: 'EXECUTION_ERROR', error: res.error };
      }

      case 'send_dm': {
        const targetUserId = String(args['target_id'] ?? '').trim();
        const text = String(args['text'] ?? '').trim();
        if (!targetUserId || !text || !ctx.guildId) {
          return {
            ok: false,
            code: 'EXECUTION_ERROR',
            error: 'target_id (user ID) and text are required for send_dm.',
          };
        }
        const res = await this.discord.sendDirectMessage(ctx.guildId, targetUserId, text);
        return res.ok
          ? { ok: true, data: res.data }
          : { ok: false, code: 'EXECUTION_ERROR', error: res.error };
      }

      case 'poll': {
        const question = String(args['title'] ?? '').trim();
        const options = Array.isArray(args['options'])
          ? args['options'].map((o) => String(o ?? '').trim()).filter(Boolean)
          : [];
        const durationHours = Number.isFinite(Number(args['hours'])) ? Number(args['hours']) : 24;
        const res = await this.discord.createPoll(ctx.channelId, {
          question,
          answers: options,
          durationHours,
          allowMultiselect: Boolean(args['multi']),
        });
        return res.ok
          ? { ok: true, data: res.data }
          : { ok: false, code: 'EXECUTION_ERROR', error: res.error };
      }
    }
  }
}
