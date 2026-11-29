import type { Collection } from 'mongodb';
import type {
  IReminderRepository,
  ReminderStatus,
  ScheduledReminder,
  UserBirthdayRecord,
} from '../../../core/ports/reminder.port.js';
import type { MongoConnection } from '../mongo.connection.js';

interface UserBirthdayDoc {
  _id: string;
  birthday?: {
    month: number;
    day: number;
    timezone: string;
    guildId?: string;
    channelId?: string;
    lastAnnouncedYear?: number;
  };
}

export class MongoReminderRepository implements IReminderRepository {
  constructor(private readonly mongo: MongoConnection) {}

  private reminders(): Collection<ScheduledReminder> | null {
    const db = this.mongo.getDb();
    return db ? db.collection<ScheduledReminder>('scheduled_reminders') : null;
  }

  private users(): Collection<UserBirthdayDoc> | null {
    const db = this.mongo.getDb();
    return db ? db.collection<UserBirthdayDoc>('users') : null;
  }

  async countPendingForUser(userId: string): Promise<number> {
    const col = this.reminders();
    if (!col) return 0;
    return col.countDocuments({ userId, status: 'pending' });
  }

  async listPendingForUser(userId: string, limit = 10): Promise<ScheduledReminder[]> {
    const col = this.reminders();
    if (!col) return [];
    return col
      .find({ userId, status: 'pending' })
      .sort({ fireAt: 1 })
      .limit(limit)
      .toArray();
  }

  async cancelReminder(userId: string, reminderId: string): Promise<boolean> {
    const col = this.reminders();
    if (!col) return false;
    const res = await col.updateOne(
      { _id: reminderId, userId, status: 'pending' },
      { $set: { status: 'cancelled' } },
    );
    return res.modifiedCount > 0;
  }

  async createReminder(reminder: ScheduledReminder): Promise<void> {
    const col = this.reminders();
    if (!col) return;
    await col.insertOne(reminder);
  }

  async claimDueReminders(now: Date, limit: number): Promise<ScheduledReminder[]> {
    const col = this.reminders();
    if (!col) return [];
    return col
      .find({ status: 'pending', fireAt: { $lte: now } })
      .sort({ fireAt: 1 })
      .limit(limit)
      .toArray();
  }

  async markStatus(id: string, status: ReminderStatus): Promise<void> {
    const col = this.reminders();
    if (!col) return;
    await col.updateOne({ _id: id }, { $set: { status } });
  }

  async setBirthday(record: UserBirthdayRecord): Promise<void> {
    const col = this.users();
    if (!col) return;
    await col.updateOne(
      { _id: record.userId },
      {
        $set: {
          birthday: {
            month: record.month,
            day: record.day,
            timezone: record.timezone,
            guildId: record.guildId,
            channelId: record.channelId,
            lastAnnouncedYear: record.lastAnnouncedYear,
          },
          updatedAt: new Date(),
        },
        $setOnInsert: { createdAt: new Date() },
      },
      { upsert: true },
    );
  }

  async findDueBirthdays(
    month: number,
    day: number,
    currentYear: number,
    limit: number,
  ): Promise<UserBirthdayRecord[]> {
    const col = this.users();
    if (!col) return [];
    const docs = await col
      .find({
        'birthday.month': month,
        'birthday.day': day,
        'birthday.lastAnnouncedYear': { $ne: currentYear },
      })
      .limit(limit)
      .toArray();

    return docs
      .filter((d) => d.birthday !== undefined)
      .map((d) => ({
        userId: d._id,
        month: d.birthday!.month,
        day: d.birthday!.day,
        timezone: d.birthday!.timezone,
        guildId: d.birthday!.guildId,
        channelId: d.birthday!.channelId,
        lastAnnouncedYear: d.birthday!.lastAnnouncedYear,
      }));
  }

  async markBirthdayAnnounced(userId: string, year: number): Promise<void> {
    const col = this.users();
    if (!col) return;
    await col.updateOne(
      { _id: userId },
      { $set: { 'birthday.lastAnnouncedYear': year, updatedAt: new Date() } },
    );
  }
}
