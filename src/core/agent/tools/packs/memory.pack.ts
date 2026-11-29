import type { GuildMemoryService } from '../../../memory/guild-memory.service.js';
import type { MemoryService } from '../../../memory/memory.service.js';
import type { ToolDeclaration } from '../../../ports/llm.port.js';
import type { MemoryFactKind, MemoryScope } from '../../../ports/memory.port.js';
import type {
  ICapabilityPack,
  ToolDispatchResult,
  ToolExecutionContext,
  ToolPermissionSpec,
} from '../tool.types.js';

type MemoryAction = 'search' | 'save' | 'forget' | 'social';

const VALID_KINDS = new Set<MemoryFactKind>([
  'identity',
  'preference',
  'project',
  'relationship',
  'event',
  'skill',
  'constraint',
  'other',
]);

export class MemoryCapabilityPack implements ICapabilityPack<MemoryAction> {
  public readonly name = 'memory';
  public readonly discriminatorKey = 'action';

  public readonly actionPermissions: Readonly<Record<MemoryAction, ToolPermissionSpec>> = {
    search: {
      access: 'everyone',
      blockWhenUrlContextActive: true,
    },
    save: {
      access: 'everyone',
      blockWhenUrlContextActive: true,
    },
    forget: {
      access: 'everyone',
      blockWhenUrlContextActive: true,
    },
    social: {
      access: 'everyone',
      guildOnly: true,
    },
  };

  constructor(
    private readonly memoryService: MemoryService,
    private readonly guildMemoryService: GuildMemoryService,
  ) {}

  isVisible(ctx: ToolExecutionContext): boolean {
    return ctx.features.userMemoryEnabled || ctx.features.serverMemoryEnabled;
  }

  buildDeclaration(ctx: ToolExecutionContext): ToolDeclaration {
    const actions: MemoryAction[] = [];
    if (ctx.features.userMemoryEnabled && !ctx.urlContextActive) {
      actions.push('search', 'save', 'forget');
    }
    if (ctx.features.serverMemoryEnabled && !ctx.isDm && ctx.guildId) {
      actions.push('social');
    }

    return {
      name: this.name,
      description: 'Long-term user/server memory and social context.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: actions.length > 0 ? actions : ['save'],
            description: 'Memory operation',
          },
          query: {
            type: 'string',
            description: 'Search query (search) or topic to forget (forget)',
          },
          fact_id: {
            type: 'string',
            description: 'Exact fact ID (optional for forget)',
          },
          fact: {
            type: 'string',
            description: 'Concise fact to remember (save)',
          },
          kind: {
            type: 'string',
            enum: [
              'identity',
              'preference',
              'project',
              'relationship',
              'event',
              'skill',
              'constraint',
              'other',
            ],
            description: 'Fact category (save)',
          },
          scope: {
            type: 'string',
            enum: ['global', 'this_context'],
            description: 'Visibility scope (save)',
          },
          target_id: {
            type: 'string',
            description: 'Target user ID (social)',
          },
        },
        required: ['action'],
      },
    };
  }

  async execute(
    action: MemoryAction,
    args: Readonly<Record<string, unknown>>,
    ctx: ToolExecutionContext,
  ): Promise<ToolDispatchResult> {
    switch (action) {
      case 'search': {
        if (!ctx.features.userMemoryEnabled) {
          return { ok: false, code: 'PERMISSION_DENIED', error: 'User memory is disabled.' };
        }
        const query = String(args['query'] ?? '').trim();
        if (!query) {
          return {
            ok: false,
            code: 'EXECUTION_ERROR',
            error: 'query is required for memory.search.',
          };
        }
        ctx.sideEffects.searchMemoryExecuted = true;
        ctx.urlContextActive = false;

        const hits = await this.memoryService.search(ctx.memoryCtx, query, { limit: 6 });
        return {
          ok: true,
          data: {
            count: hits.length,
            facts: hits.map((h) => ({
              id: h.factId,
              kind: h.kind,
              text: h.text,
              visibility: h.visibilityTag,
              score: Number(h.score.toFixed(3)),
            })),
          },
        };
      }

      case 'save': {
        if (!ctx.features.userMemoryEnabled) {
          return { ok: false, code: 'PERMISSION_DENIED', error: 'User memory is disabled.' };
        }
        const text = String(args['fact'] ?? args['text'] ?? '').trim();
        if (!text) {
          return { ok: false, code: 'EXECUTION_ERROR', error: 'fact is required for memory.save.' };
        }
        const rawKind = String(args['kind'] ?? 'other') as MemoryFactKind;
        const kind: MemoryFactKind = VALID_KINDS.has(rawKind) ? rawKind : 'other';
        const scopeArg = String(args['scope'] ?? 'this_context');
        const userApprovedGlobal =
          /\b(global|everywhere|all servers|across servers|every server)\b/i.test(
            ctx.currentMessage.cleanContent,
          );
        const allowGlobal =
          scopeArg === 'global' && (ctx.memoryCtx.kind !== 'dm' || userApprovedGlobal);
        const scope: MemoryScope = allowGlobal
          ? { kind: 'global' }
          : ctx.memoryCtx.kind === 'dm'
            ? { kind: 'dm' }
            : { kind: 'guild', guildId: ctx.memoryCtx.guildId };

        const res = await this.memoryService.saveExplicit(ctx.memoryCtx, {
          text,
          kind,
          scope,
          channelId: ctx.channelId,
          messageId: ctx.currentMessage.messageId,
        });
        if (!res.saved) {
          return {
            ok: false,
            code: 'EXECUTION_ERROR',
            error: res.blockedReason ?? 'Could not save fact.',
          };
        }
        ctx.sideEffects.memoryMutated = true;
        return { ok: true, data: { saved: true, action: res.action } };
      }

      case 'forget': {
        if (!ctx.features.userMemoryEnabled) {
          return { ok: false, code: 'PERMISSION_DENIED', error: 'User memory is disabled.' };
        }
        const factId =
          typeof args['fact_id'] === 'string' && args['fact_id'].trim()
            ? args['fact_id'].trim()
            : undefined;
        const query =
          typeof args['query'] === 'string' && args['query'].trim()
            ? args['query'].trim()
            : undefined;
        if (!factId && !query) {
          return {
            ok: false,
            code: 'EXECUTION_ERROR',
            error: 'Provide fact_id or query for memory.forget.',
          };
        }
        const res = await this.memoryService.forget(ctx.memoryCtx, { factId, query });
        if (res.deletedCount > 0) ctx.sideEffects.memoryMutated = true;
        return { ok: true, data: { forgotten: res.deletedCount, deletedIds: res.deletedIds } };
      }

      case 'social': {
        if (!ctx.features.serverMemoryEnabled || !ctx.guildId) {
          return {
            ok: false,
            code: 'SCOPE_DENIED',
            error: 'Server memory is disabled or not in a guild.',
          };
        }
        const targetId = String(args['target_id'] ?? '').trim();
        if (!targetId) {
          return {
            ok: false,
            code: 'EXECUTION_ERROR',
            error: 'target_id is required for memory.social.',
          };
        }
        const [member, edge] = await Promise.all([
          this.guildMemoryService.getMemberProfile(ctx.guildId, targetId),
          this.guildMemoryService.getSocialEdge(ctx.guildId, ctx.userId, targetId),
        ]);
        return {
          ok: true,
          data: {
            member: member
              ? {
                  displayName: member.displayName,
                  roles: member.rolesSnapshot,
                  badges: member.badges,
                  serverFacts: member.serverFacts,
                }
              : null,
            relationship: edge
              ? {
                  relationType: edge.relationType,
                  sentiment: edge.sentiment,
                  summary: edge.summary,
                  status: edge.status,
                }
              : null,
          },
        };
      }
    }
  }
}
