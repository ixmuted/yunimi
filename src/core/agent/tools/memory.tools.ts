import type { ToolDeclaration } from '../../ports/llm.port.js';
import type { MemoryContext, MemoryFactKind, MemoryScope } from '../../ports/memory.port.js';
import type { GuildMemoryService } from '../../memory/guild-memory.service.js';
import type { MemoryService } from '../../memory/memory.service.js';

export const MEMORY_TOOL_NAMES = {
  SEARCH_MEMORY: 'search_memory',
  SAVE_MEMORY: 'save_memory',
  FORGET_MEMORY: 'forget_memory',
  GET_SOCIAL_CONTEXT: 'get_social_context',
} as const;

export const MEMORY_TOOL_DECLARATIONS: readonly ToolDeclaration[] = [
  {
    name: MEMORY_TOOL_NAMES.SEARCH_MEMORY,
    description:
      'Search the current user saved long-term memories semantically. userId and guildId are injected automatically by the server.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'What to search for in the user memory.',
        },
        limit: {
          type: 'number',
          description: 'Maximum results (1 to 8).',
        },
      },
      required: ['query'],
    },
  },
  {
    name: MEMORY_TOOL_NAMES.SAVE_MEMORY,
    description:
      'Explicitly save a durable fact the current user asked you to remember. Never store passwords, IDs, financial accounts, or private third-party info.',
    parameters: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description: 'Concise fact to remember (max 240 chars).',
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
          description: 'Category of memory fact.',
        },
        scope: {
          type: 'string',
          enum: ['global', 'this_context'],
          description: 'Use "global" for general preferences or "this_context" for current server/DM.',
        },
      },
      required: ['text'],
    },
  },
  {
    name: MEMORY_TOOL_NAMES.FORGET_MEMORY,
    description:
      'Delete a specific saved memory fact by factId or matching phrase for the current user.',
    parameters: {
      type: 'object',
      properties: {
        factId: {
          type: 'string',
          description: 'Exact fact ID if known.',
        },
        query: {
          type: 'string',
          description: 'Phrase describing the memory to forget.',
        },
      },
    },
  },
  {
    name: MEMORY_TOOL_NAMES.GET_SOCIAL_CONTEXT,
    description:
      'Look up public in-server facts or user-to-user relationship context in the current server when server memory is enabled.',
    parameters: {
      type: 'object',
      properties: {
        targetUserId: {
          type: 'string',
          description: 'Discord user ID of another member in this server.',
        },
      },
      required: ['targetUserId'],
    },
  },
] as const;

export interface MemoryToolExecutionContext {
  readonly memoryCtx: MemoryContext;
  readonly channelId: string;
  readonly messageId: string;
  readonly userMemoryEnabled: boolean;
  readonly serverMemoryEnabled: boolean;
}

export class MemoryToolsExecutor {
  constructor(
    private readonly memoryService: MemoryService,
    private readonly guildMemoryService: GuildMemoryService,
  ) {}

  isMemoryTool(name: string): boolean {
    return (Object.values(MEMORY_TOOL_NAMES) as string[]).includes(name);
  }

  async execute(
    name: string,
    args: Record<string, unknown>,
    ctx: MemoryToolExecutionContext,
  ): Promise<Record<string, unknown>> {
    switch (name) {
      case MEMORY_TOOL_NAMES.SEARCH_MEMORY: {
        if (!ctx.userMemoryEnabled) {
          return { ok: false, error: 'User memory is disabled. Enable it in /settings user.' };
        }
        const query = typeof args['query'] === 'string' ? args['query'].trim() : '';
        if (!query) return { ok: false, error: 'Missing query.' };
        const limit =
          typeof args['limit'] === 'number'
            ? Math.max(1, Math.min(8, Math.floor(args['limit'])))
            : 6;
        const hits = await this.memoryService.search(ctx.memoryCtx, query, { limit });
        return {
          ok: true,
          results: hits.map((h) => ({
            factId: h.factId,
            kind: h.kind,
            text: h.text,
            tag: h.visibilityTag,
            score: Number(h.score.toFixed(3)),
          })),
        };
      }

      case MEMORY_TOOL_NAMES.SAVE_MEMORY: {
        if (!ctx.userMemoryEnabled) {
          return { ok: false, error: 'User memory is disabled. Enable it in /settings user.' };
        }
        const text = typeof args['text'] === 'string' ? args['text'].trim() : '';
        if (!text) return { ok: false, error: 'Missing fact text.' };
        const kind = (typeof args['kind'] === 'string' ? args['kind'] : 'other') as MemoryFactKind;
        const scopeArg = typeof args['scope'] === 'string' ? args['scope'] : 'this_context';
        const scope: MemoryScope =
          scopeArg === 'global'
            ? { kind: 'global' }
            : ctx.memoryCtx.kind === 'dm'
              ? { kind: 'dm' }
              : { kind: 'guild', guildId: ctx.memoryCtx.guildId };

        const res = await this.memoryService.saveExplicit(ctx.memoryCtx, {
          text,
          kind,
          scope,
          channelId: ctx.channelId,
          messageId: ctx.messageId,
        });
        return { ok: res.saved, action: res.action, error: res.blockedReason };
      }

      case MEMORY_TOOL_NAMES.FORGET_MEMORY: {
        if (!ctx.userMemoryEnabled) {
          return { ok: false, error: 'User memory is disabled.' };
        }
        const factId = typeof args['factId'] === 'string' ? args['factId'].trim() : undefined;
        const query = typeof args['query'] === 'string' ? args['query'].trim() : undefined;
        if (!factId && !query) {
          return { ok: false, error: 'Provide either factId or query.' };
        }
        const res = await this.memoryService.forget(ctx.memoryCtx, { factId, query });
        return { ok: true, deletedCount: res.deletedCount, deletedIds: res.deletedIds };
      }

      case MEMORY_TOOL_NAMES.GET_SOCIAL_CONTEXT: {
        if (!ctx.serverMemoryEnabled || ctx.memoryCtx.kind !== 'guild') {
          return { ok: false, error: 'Server memory is not enabled in this context.' };
        }
        const targetUserId =
          typeof args['targetUserId'] === 'string' ? args['targetUserId'].trim() : '';
        if (!targetUserId) return { ok: false, error: 'Missing targetUserId.' };

        const [member, edge] = await Promise.all([
          this.guildMemoryService.getMemberProfile(ctx.memoryCtx.guildId, targetUserId),
          this.guildMemoryService.getSocialEdge(
            ctx.memoryCtx.guildId,
            ctx.memoryCtx.userId,
            targetUserId,
          ),
        ]);
        return {
          ok: true,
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
        };
      }

      default:
        return { ok: false, error: `Unknown memory tool: ${name}` };
    }
  }
}
