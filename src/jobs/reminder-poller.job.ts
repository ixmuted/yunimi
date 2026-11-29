import type { Client } from 'discord.js';
import { LIMITS } from '../config/limits.config.js';
import type { IReminderRepository } from '../core/ports/reminder.port.js';
import { logger } from '../shared/logger.js';

export interface ReminderPollerDeps {
  discordClient: Client;
  reminderRepo: IReminderRepository;
  intervalMs?: number;
  batchLimit?: number;
}

/**
 * Single lightweight 30-second poller for persistent MongoDB reminders & daily birthdays.
 * Zero per-reminder setTimeout handles; survives Render restarts cleanly.
 */
export class ReminderPollerJob {
  private readonly log = logger.child({ module: 'reminder-poller-job' });
  private readonly intervalMs: number;
  private readonly batchLimit: number;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private lastBirthdayCheckDate = '';

  constructor(private readonly deps: ReminderPollerDeps) {
    this.intervalMs = deps.intervalMs ?? LIMITS.TOOLS.REMINDER_POLL_INTERVAL_MS;
    this.batchLimit = deps.batchLimit ?? LIMITS.TOOLS.REMINDER_BATCH_LIMIT;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.intervalMs);
    this.timer.unref();
    this.log.info({ intervalMs: this.intervalMs }, 'ReminderPollerJob started');
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      this.log.info('ReminderPollerJob stopped');
    }
  }

  async tick(now = new Date()): Promise<{ remindersSent: number; birthdaysSent: number }> {
    if (this.running) return { remindersSent: 0, birthdaysSent: 0 };
    this.running = true;

    let remindersSent = 0;
    let birthdaysSent = 0;

    try {
      const due = await this.deps.reminderRepo.claimDueReminders(now, this.batchLimit);
      for (const item of due) {
        try {
          const delivered = await this.deliverMessage(
            item.channelId,
            item.userId,
            item.isDm,
            `⏰ <@${item.userId}> Reminder: ${item.message}`,
          );
          await this.deps.reminderRepo.markStatus(item._id, delivered ? 'sent' : 'failed');
          if (delivered) remindersSent += 1;
        } catch (err) {
          this.log.warn({ err, reminderId: item._id }, 'Reminder delivery failed');
          await this.deps.reminderRepo.markStatus(item._id, 'failed').catch(() => undefined);
        }
      }

      // Check birthdays once per UTC hour-window per day
      const utcKey = `${now.getUTCFullYear()}-${now.getUTCMonth() + 1}-${now.getUTCDate()}`;
      if (utcKey !== this.lastBirthdayCheckDate && now.getUTCHours() >= 0) {
        this.lastBirthdayCheckDate = utcKey;
        const dueBirthdays = await this.deps.reminderRepo.findDueBirthdays(
          now.getUTCMonth() + 1,
          now.getUTCDate(),
          now.getUTCFullYear(),
          25,
        );
        for (const bday of dueBirthdays) {
          try {
            const delivered = bday.channelId
              ? await this.deliverMessage(
                  bday.channelId,
                  bday.userId,
                  !bday.guildId,
                  `🎂 Happy Birthday <@${bday.userId}>!`,
                )
              : false;
            if (delivered) {
              await this.deps.reminderRepo.markBirthdayAnnounced(bday.userId, now.getUTCFullYear());
              birthdaysSent += 1;
            }
          } catch (err) {
            this.log.warn({ err, userId: bday.userId }, 'Birthday announcement failed');
          }
        }
      }
    } catch (err) {
      this.log.warn({ err }, 'ReminderPollerJob tick failed');
    } finally {
      this.running = false;
    }

    return { remindersSent, birthdaysSent };
  }

  private async deliverMessage(
    channelId: string,
    userId: string,
    isDm: boolean,
    content: string,
  ): Promise<boolean> {
    if (isDm) {
      const user = await this.deps.discordClient.users.fetch(userId).catch(() => null);
      if (!user) return false;
      await user.send({ content, allowedMentions: { users: [userId] } });
      return true;
    }

    const ch =
      this.deps.discordClient.channels.cache.get(channelId) ??
      (await this.deps.discordClient.channels.fetch(channelId).catch(() => null));
    if (!ch || !ch.isSendable()) return false;
    await ch.send({ content, allowedMentions: { users: [userId] } });
    return true;
  }
}
