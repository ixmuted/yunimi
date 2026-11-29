import { formatDateInTimezone, isValidIanaTimezone } from '../../../shared/date.helpers.js';
import type { ToolDeclaration } from '../../ports/llm.port.js';
import type { ConversationMessage } from '../../ports/storage.port.js';
import type { NormalizedMessage } from '../../ports/transport.port.js';
import type { EffectiveSettingsService } from '../../settings/effective-settings.service.js';

export const TIME_TOOL_NAMES = {
  SET_TIMEZONE: 'set_timezone',
  GET_CURRENT_DATETIME: 'get_current_datetime',
  GET_MESSAGE_TIMESTAMP: 'get_message_timestamp',
} as const;

export const TIME_TOOL_DECLARATIONS: readonly ToolDeclaration[] = [
  {
    name: TIME_TOOL_NAMES.SET_TIMEZONE,
    description:
      'Set or update the user timezone using a valid IANA timezone identifier (e.g., "Asia/Kolkata", "America/New_York", "Europe/London", "UTC").',
    parameters: {
      type: 'object',
      properties: {
        timezone: {
          type: 'string',
          description: 'Valid IANA timezone name such as "Asia/Kolkata" or "UTC".',
        },
      },
      required: ['timezone'],
    },
  },
  {
    name: TIME_TOOL_NAMES.GET_CURRENT_DATETIME,
    description:
      'Get the exact current date and time in UTC ISO-8601 and in the user configured timezone.',
    parameters: {
      type: 'object',
      properties: {},
      required: [],
    },
  },
  {
    name: TIME_TOOL_NAMES.GET_MESSAGE_TIMESTAMP,
    description:
      'Get the exact timestamp of the current message, replied message, forwarded message, or a matching message from the latest 10 messages.',
    parameters: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          enum: ['current', 'replied', 'forwarded', 'search'],
          description: 'Which message timestamp to inspect.',
        },
        query: {
          type: 'string',
          description: 'Keyword or author name when target is "search".',
        },
      },
      required: ['target'],
    },
  },
] as const;

export interface TimeToolExecutionContext {
  userId: string;
  timezone: string;
  currentMessage: NormalizedMessage;
  recentMessages: readonly ConversationMessage[];
}

export class TimeToolsExecutor {
  constructor(private readonly settingsService: EffectiveSettingsService) {}

  async execute(
    name: string,
    args: Record<string, unknown>,
    ctx: TimeToolExecutionContext,
  ): Promise<Record<string, unknown>> {
    switch (name) {
      case TIME_TOOL_NAMES.SET_TIMEZONE:
        return this.setTimezone(args, ctx);
      case TIME_TOOL_NAMES.GET_CURRENT_DATETIME:
        return this.getCurrentDatetime(ctx);
      case TIME_TOOL_NAMES.GET_MESSAGE_TIMESTAMP:
        return this.getMessageTimestamp(args, ctx);
      default:
        return { ok: false, error: `Unknown tool: ${name}` };
    }
  }

  private async setTimezone(
    args: Record<string, unknown>,
    ctx: TimeToolExecutionContext,
  ): Promise<Record<string, unknown>> {
    const rawTz = typeof args['timezone'] === 'string' ? args['timezone'].trim() : '';
    if (!rawTz || !isValidIanaTimezone(rawTz)) {
      return {
        ok: false,
        error: `Invalid IANA timezone "${rawTz}". Example valid values: "Asia/Kolkata", "America/New_York", "UTC".`,
      };
    }

    await this.settingsService.updateUserSettings(ctx.userId, { timezone: rawTz });
    ctx.timezone = rawTz;

    const now = new Date();
    return {
      ok: true,
      timezone: rawTz,
      currentTimeFormatted: formatDateInTimezone(now, rawTz),
      utcIso: now.toISOString(),
    };
  }

  private getCurrentDatetime(ctx: TimeToolExecutionContext): Record<string, unknown> {
    const now = new Date();
    const tz = isValidIanaTimezone(ctx.timezone) ? ctx.timezone : 'UTC';
    return {
      ok: true,
      timezone: tz,
      utcIso: now.toISOString(),
      unixSeconds: Math.floor(now.getTime() / 1000),
      formatted: formatDateInTimezone(now, tz),
    };
  }

  private getMessageTimestamp(
    args: Record<string, unknown>,
    ctx: TimeToolExecutionContext,
  ): Record<string, unknown> {
    const target = typeof args['target'] === 'string' ? args['target'] : 'current';
    const tz = isValidIanaTimezone(ctx.timezone) ? ctx.timezone : 'UTC';

    if (target === 'current') {
      const dt = new Date(ctx.currentMessage.timestampIso);
      return {
        ok: true,
        target: 'current',
        messageId: ctx.currentMessage.messageId,
        author: ctx.currentMessage.authorName,
        timezone: tz,
        utcIso: dt.toISOString(),
        formatted: formatDateInTimezone(dt, tz),
      };
    }

    if (target === 'replied') {
      const reply = ctx.currentMessage.replyContext;
      if (!reply) {
        return { ok: false, error: 'Current message is not replying to another message.' };
      }
      const dt = new Date(reply.timestampIso);
      return {
        ok: true,
        target: 'replied',
        messageId: reply.messageId,
        author: reply.authorName,
        timezone: tz,
        utcIso: dt.toISOString(),
        formatted: formatDateInTimezone(dt, tz),
      };
    }

    if (target === 'forwarded') {
      const fwd = ctx.currentMessage.forwards.find((f) => Boolean(f.timestampIso));
      if (!fwd?.timestampIso) {
        return { ok: false, error: 'No forwarded message timestamp found on this message.' };
      }
      const dt = new Date(fwd.timestampIso);
      return {
        ok: true,
        target: 'forwarded',
        timezone: tz,
        utcIso: dt.toISOString(),
        formatted: formatDateInTimezone(dt, tz),
      };
    }

    if (target === 'search') {
      const query = typeof args['query'] === 'string' ? args['query'].trim().toLowerCase() : '';
      const matches = [...ctx.recentMessages]
        .reverse()
        .filter((m) => {
          if (!query) return true;
          return (
            m.content.toLowerCase().includes(query) ||
            (m.authorName?.toLowerCase().includes(query) ?? false)
          );
        })
        .slice(0, 3)
        .map((m) => ({
          role: m.role,
          author: m.authorName ?? m.role,
          messageId: m.messageId,
          snippet: m.content.slice(0, 120),
          utcIso: m.timestamp.toISOString(),
          formatted: formatDateInTimezone(m.timestamp, tz),
        }));

      if (matches.length === 0) {
        return { ok: false, error: `No recent message matched "${query}".` };
      }
      return { ok: true, target: 'search', timezone: tz, matches };
    }

    return { ok: false, error: `Unsupported target "${target}".` };
  }
}
