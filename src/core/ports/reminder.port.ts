// Pure hexagonal port — ZERO MongoDB/Discord imports.

export type ReminderStatus = 'pending' | 'sent' | 'failed';

export interface ScheduledReminder {
  _id: string;
  userId: string;
  guildId?: string;
  channelId: string;
  isDm: boolean;
  message: string;
  fireAt: Date;
  status: ReminderStatus;
  createdAt: Date;
}

export interface UserBirthdayRecord {
  userId: string;
  month: number; // 1-12
  day: number; // 1-31
  timezone: string;
  guildId?: string;
  channelId?: string;
  lastAnnouncedYear?: number;
}

export interface IReminderRepository {
  countPendingForUser(userId: string): Promise<number>;
  createReminder(reminder: ScheduledReminder): Promise<void>;
  claimDueReminders(now: Date, limit: number): Promise<ScheduledReminder[]>;
  markStatus(id: string, status: ReminderStatus): Promise<void>;
  setBirthday(record: UserBirthdayRecord): Promise<void>;
  findDueBirthdays(month: number, day: number, currentYear: number, limit: number): Promise<UserBirthdayRecord[]>;
  markBirthdayAnnounced(userId: string, year: number): Promise<void>;
}
