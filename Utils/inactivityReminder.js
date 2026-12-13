const dayjs = require('dayjs');

const DEFAULT_REMINDER_DAYS = 3;

// 宛名：日記リマインダー（routes/allaboutme.js）と同じ順で 表示名 → ユーザー名。
// Userモデルにニックネーム・氏名の項目は無いので、この2つを順に見る。空白だけの値は空とみなす。
const resolveRecipientName = (user) => {
  for (const value of [user?.displayname, user?.username]) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
};

const resolveReminderDays = (user) => (
  Number.isInteger(user?.inactivityReminderDays) && user.inactivityReminderDays >= 1
    ? user.inactivityReminderDays
    : DEFAULT_REMINDER_DAYS
);

// 最終入力日から今日までの日数（日付単位）。入力が無い・日付が読めないときは null。
const daysSinceLastEntry = (lastDate, now = new Date()) => {
  if (!lastDate) return null;
  const last = dayjs(lastDate);
  if (!last.isValid()) return null;
  return Math.max(0, dayjs(now).startOf('day').diff(last.startOf('day'), 'day'));
};

// 送るのは「入力が一件も無い人」と「最終入力から設定日数以上経った人」だけ。
const shouldSendInactivityReminder = (days, reminderDays) => (
  days === null || (Number.isFinite(days) && days >= reminderDays)
);

// 件名と本文で同じ name / days を使う。
const buildInactivityReminderMail = ({ name, days, url }) => {
  const hasDays = Number.isFinite(days);
  const salutation = name ? `${name}さん、` : '';
  const subject = hasDays
    ? `【家計簿入力のご案内】${salutation}最近の入力はお済みですか？`
    : `【家計簿入力のご案内】${salutation}家計簿をつけてみませんか？`;
  return {
    subject,
    templateName: 'aweekReminder',
    templateData: { name, days: hasDays ? days : null, url }
  };
};

module.exports = {
  DEFAULT_REMINDER_DAYS,
  resolveRecipientName,
  resolveReminderDays,
  daysSinceLastEntry,
  shouldSendInactivityReminder,
  buildInactivityReminderMail
};
