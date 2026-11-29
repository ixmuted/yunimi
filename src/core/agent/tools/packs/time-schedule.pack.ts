import { randomUUID } from 'node:crypto';
import { LIMITS } from '../../../../config/limits.config.js';
import {
  formatDateInTimezone,
  isValidIanaTimezone,
} from '../../../../shared/date.helpers.js';
import type { ToolDeclaration } from '../../../ports/llm.port.js';
import type { IReminderRepository } from '../../../ports/reminder.port.js';
import type { EffectiveSettingsService } from '../../../settings/effective-settings.service.js';
import type {
  ICapabilityPack,
  ToolDispatchResult,
  ToolExecutionContext,
  ToolPermissionSpec,
} from '../tool.types.js';

type TimeScheduleAction = 'now' | 'set_tz' | 'msg_time' | 'elapsed' | 'remind' | 'list_reminders' | 'cancel_reminder' | 'birthday';

const DAYS_IN_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const DISCORD_EPOCH_MS = 1420070400000;

function decodeDiscordSnowflake(id: string): Date | null {
  if (!/^\d{17,20}$/.test(id)) return null;
  try {
    const ms = Number(BigInt(id) >> 22n) + DISCORD_EPOCH_MS;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d;
  } catch {
    return null;
  }
}

/**
 * Parses relative delays (`in 20m`, `in 2 hours`, `in 1d 3h`, `tomorrow 9am`) or ISO-8601 strings
 * into a future UTC Date. Pure JS, zero external dependencies.
 */
export function parseReminderTime(raw: string, nowMs = Date.now()): Date | null {
  const input = raw.trim();
  if (!input) return null;

  const relPattern =
    /^(?:in\s+)?((?:\d+\s*(?:s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|wk|wks|week|weeks)\s*)+)$/i;
  const relMatch = input.match(relPattern);
  if (relMatch?.[1]) {
    let totalMs = 0;
    const unitRe =
      /(\d+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|wk|wks|week|weeks)/gi;
    let m: RegExpExecArray | null;
    while ((m = unitRe.exec(relMatch[1])) !== null) {
      const n = Number(m[1]);
      const unit = m[2]!.toLowerCase();
      if (unit.startsWith('s')) totalMs += n * 1_000;
      else if (unit.startsWith('m')) totalMs += n * 60_000;
      else if (unit.startsWith('h')) totalMs += n * 3_600_000;
      else if (unit.startsWith('d')) totalMs += n * 86_400_000;
      else if (unit.startsWith('w')) totalMs += n * 7 * 86_400_000;
    }
    if (totalMs >= 30_000 && totalMs <= 365 * 86_400_000) {
      return new Date(nowMs + totalMs);
    }
    return null;
  }

  const tomorrowMatch = input.match(/^tomorrow(?:\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?)?$/i);
  if (tomorrowMatch) {
    const base = new Date(nowMs + 86_400_000);
    let hour = tomorrowMatch[1] ? Number(tomorrowMatch[1]) : 9;
    const minute = tomorrowMatch[2] ? Number(tomorrowMatch[2]) : 0;
    const meridiem = tomorrowMatch[3]?.toLowerCase();
    if (meridiem === 'pm' && hour < 12) hour += 12;
    if (meridiem === 'am' && hour === 12) hour = 0;
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      base.setUTCHours(hour, minute, 0, 0);
      return base;
    }
    return null;
  }

  const parsedMs = Date.parse(input);
  if (Number.isFinite(parsedMs) && parsedMs > nowMs + 10_000) {
    return new Date(parsedMs);
  }
  return null;
}

function formatDurationHuman(diffMs: number): string {
  const sec = Math.max(0, Math.floor(diffMs / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ${sec % 60}s`;
  const hrs = Math.floor(min / 60);
  if (hrs < 24) return `${hrs}h ${min % 60}m`;
  const days = Math.floor(hrs / 24);
  return `${days}d ${hrs % 24}h`;
}

export class TimeScheduleCapabilityPack implements ICapabilityPack<TimeScheduleAction> {
  public readonly name = 'time_schedule';
  public readonly discriminatorKey = 'action';

  public readonly actionPermissions: Readonly<Record<TimeScheduleAction, ToolPermissionSpec>> = {
    now: { access: 'everyone' },
    set_tz: { access: 'everyone', blockWhenUrlContextActive: true },
    msg_time: { access: 'everyone' },
    elapsed: { access: 'everyone' },
    remind: {
      access: 'everyone',
      blockWhenUrlContextActive: true,
      rateLimit: { maxCalls: 3, windowMs: 60_000, scope: 'user' },
    },
    list_reminders: { access: 'everyone' },
    cancel_reminder: { access: 'everyone', blockWhenUrlContextActive: true },
    birthday: { access: 'everyone', blockWhenUrlContextActive: true },
  };

  constructor(
    private readonly settingsService: EffectiveSettingsService,
    private readonly reminderRepo?: IReminderRepository,
  ) {}

  isVisible(): boolean {
    return true;
  }

  buildDeclaration(ctx?: ToolExecutionContext): ToolDeclaration {
    const urlLocked = Boolean(ctx?.urlContextActive);
    const actions: TimeScheduleAction[] = ['now', 'msg_time', 'elapsed'];
    if (!urlLocked) actions.push('set_tz');
    if (this.reminderRepo) {
      actions.push('list_reminders');
      if (!urlLocked) actions.push('remind', 'cancel_reminder', 'birthday');
    }

    return {
      name: this.name,
      description: 'Timezones, message timestamps, elapsed time, reminders, and birthdays.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: actions,
            description: 'Time/schedule op',
          },
          tz: {
            type: 'string',
            description: 'IANA timezone (e.g. Asia/Kolkata) for set_tz/now',
          },
          msg_id: {
            type: 'string',
            description: 'Message ID for msg_time',
          },
          when: {
            type: 'string',
            description: 'Relative delay (e.g. in 2h, in 30m) or ISO datetime for remind',
          },
          text: {
            type: 'string',
            description: 'Reminder message text',
          },
          reminder_id: {
            type: 'string',
            description: 'Reminder ID for cancel_reminder',
          },
          month: {
            type: 'integer',
            description: 'Birth month 1-12',
          },
          day: {
            type: 'integer',
            description: 'Birth day 1-31',
          },
        },
        required: ['action'],
      },
    };
  }

  async execute(
    action: TimeScheduleAction,
    args: Readonly<Record<string, unknown>>,
    ctx: ToolExecutionContext,
  ): Promise<ToolDispatchResult> {
    switch (action) {
      case 'now': {
        const requested = typeof args['tz'] === 'string' ? args['tz'].trim() : '';
        const tz = requested && isValidIanaTimezone(requested) ? requested : ctx.timezone;
        const now = new Date();
        return {
          ok: true,
          data: {
            timezone: tz,
            formatted: formatDateInTimezone(now, tz),
            isoUtc: now.toISOString(),
            unixSeconds: Math.floor(now.getTime() / 1000),
          },
        };
      }

      case 'set_tz': {
        const tz = String(args['tz'] ?? '').trim();
        if (!isValidIanaTimezone(tz)) {
          return {
            ok: false,
            code: 'EXECUTION_ERROR',
            error: `Invalid IANA timezone "${tz}". Example: "Asia/Kolkata" or "America/New_York".`,
          };
        }
        await this.settingsService.updateUserSettings(ctx.userId, { timezone: tz });
        return {
          ok: true,
          data: {
            timezone: tz,
            currentLocalTime: formatDateInTimezone(new Date(), tz),
          },
        };
      }

      case 'msg_time': {
        const msgId = String(args['msg_id'] ?? '').trim();
        const tsDate = msgId
          ? this.resolveMessageDate(msgId, ctx)
          : new Date(ctx.currentMessage.timestampIso);
        if (!tsDate) {
          return {
            ok: false,
            code: 'EXECUTION_ERROR',
            error: `Could not resolve timestamp for "${msgId}".`,
          };
        }
        return {
          ok: true,
          data: {
            messageId: msgId || ctx.currentMessage.messageId,
            timezone: ctx.timezone,
            formatted: formatDateInTimezone(tsDate, ctx.timezone),
            isoUtc: tsDate.toISOString(),
          },
        };
      }

      case 'elapsed': {
        const currentMs = Date.parse(ctx.currentMessage.timestampIso) || Date.now();
        const prev = [...ctx.recentMessages]
          .reverse()
          .find((m) => m.messageId !== ctx.currentMessage.messageId);
        if (!prev) {
          return {
            ok: true,
            data: { elapsed: 'no prior message in window', diffSeconds: null },
          };
        }
        const diffMs = Math.max(0, currentMs - prev.timestamp.getTime());
        return {
          ok: true,
          data: {
            elapsed: formatDurationHuman(diffMs),
            diffSeconds: Math.floor(diffMs / 1000),
            previousAuthor: prev.authorName ?? prev.role,
          },
        };
      }

      case 'remind': {
        if (!this.reminderRepo) {
          return { ok: false, code: 'EXECUTION_ERROR', error: 'Reminders are not configured.' };
        }
        const when = String(args['when'] ?? '').trim();
        const text = String(args['text'] ?? '').trim().slice(0, 400);
        if (!when || !text) {
          return {
            ok: false,
            code: 'EXECUTION_ERROR',
            error: 'Both "when" and "text" are required to set a reminder.',
          };
        }
        const fireAt = parseReminderTime(when);
        if (!fireAt) {
          return {
            ok: false,
            code: 'EXECUTION_ERROR',
            error: `Could not parse "${when}" as a future time (use e.g. "in 20m", "in 2 hours", or ISO-8601).`,
          };
        }
        const pendingCount = await this.reminderRepo.countPendingForUser(ctx.userId);
        if (pendingCount >= LIMITS.TOOLS.MAX_PENDING_REMINDERS_PER_USER) {
          return {
            ok: false,
            code: 'RATE_LIMITED',
            error: `You already have ${LIMITS.TOOLS.MAX_PENDING_REMINDERS_PER_USER} pending reminders.`,
          };
        }
        const id = randomUUID();
        await this.reminderRepo.createReminder({
          _id: id,
          userId: ctx.userId,
          guildId: ctx.guildId,
          channelId: ctx.channelId,
          isDm: ctx.isDm,
          message: text,
          fireAt,
          status: 'pending',
          createdAt: new Date(),
        });
        return {
          ok: true,
          data: {
            reminderId: id,
            fireAtIso: fireAt.toISOString(),
            fireAtLocal: formatDateInTimezone(fireAt, ctx.timezone),
            message: text,
          },
        };
      }

      case 'list_reminders': {
        if (!this.reminderRepo?.listPendingForUser) {
          return { ok: false, code: 'EXECUTION_ERROR', error: 'Reminders are not configured.' };
        }
        const pending = await this.reminderRepo.listPendingForUser(
          ctx.userId,
          LIMITS.TOOLS.MAX_PENDING_REMINDERS_PER_USER,
        );
        return {
          ok: true,
          data: {
            count: pending.length,
            reminders: pending.map((r) => ({
              reminderId: r._id,
              message: r.message,
              fireAtIso: r.fireAt.toISOString(),
              fireAtLocal: formatDateInTimezone(r.fireAt, ctx.timezone),
            })),
          },
        };
      }

      case 'cancel_reminder': {
        if (!this.reminderRepo?.cancelReminder) {
          return { ok: false, code: 'EXECUTION_ERROR', error: 'Reminders are not configured.' };
        }
        const reminderId = String(args['reminder_id'] ?? '').trim();
        if (!reminderId) {
          return {
            ok: false,
            code: 'EXECUTION_ERROR',
            error: 'reminder_id is required for cancel_reminder.',
          };
        }
        const cancelled = await this.reminderRepo.cancelReminder(ctx.userId, reminderId);
        if (!cancelled) {
          return {
            ok: false,
            code: 'EXECUTION_ERROR',
            error: `No pending reminder found with ID "${reminderId}".`,
          };
        }
        return { ok: true, data: { cancelled: true, reminderId } };
      }

      case 'birthday': {
        if (!this.reminderRepo) {
          return { ok: false, code: 'EXECUTION_ERROR', error: 'Birthdays are not configured.' };
        }
        const month = Number(args['month']);
        const day = Number(args['day']);
        if (
          !Number.isInteger(month) ||
          !Number.isInteger(day) ||
          month < 1 ||
          month > 12 ||
          day < 1 ||
          day > (DAYS_IN_MONTH[month] ?? 0)
        ) {
          return {
            ok: false,
            code: 'EXECUTION_ERROR',
            error: 'Provide a valid calendar month (1-12) and day.',
          };
        }
        await this.reminderRepo.setBirthday({
          userId: ctx.userId,
          month,
          day,
          timezone: ctx.timezone,
          guildId: ctx.guildId,
          channelId: ctx.channelId,
        });
        return {
          ok: true,
          data: { saved: true, month, day, timezone: ctx.timezone },
        };
      }
    }
  }

  private resolveMessageDate(msgId: string, ctx: ToolExecutionContext): Date | null {
    if (msgId === ctx.currentMessage.messageId) {
      return new Date(ctx.currentMessage.timestampIso);
    }
    if (ctx.currentMessage.replyContext?.messageId === msgId) {
      return new Date(ctx.currentMessage.replyContext.timestampIso);
    }
    const found = ctx.recentMessages.find((m) => m.messageId === msgId);
    if (found) return found.timestamp;
    return decodeDiscordSnowflake(msgId);
  }
}
