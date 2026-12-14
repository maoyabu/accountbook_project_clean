const SystemSetting = require('../models/systemSetting');
const Log = require('../models/log');

// ページアクセスログの保存期間（日）
const SETTING_KEY = 'pageLogRetentionDays';
const DEFAULT_RETENTION_DAYS = 180;
const MIN_RETENTION_DAYS = 1;
const MAX_RETENTION_DAYS = 365;
const DAY_MS = 24 * 60 * 60 * 1000;

// 1〜365 の整数だけを受け付ける。それ以外は null
const parseRetentionDays = (value) => {
  const text = String(value ?? '').trim();
  if (!/^\d+$/.test(text)) return null;
  const days = Number(text);
  return days >= MIN_RETENTION_DAYS && days <= MAX_RETENTION_DAYS ? days : null;
};

const getPageLogRetentionDays = async () => {
  const setting = await SystemSetting.findOne({ key: SETTING_KEY }).lean();
  return parseRetentionDays(setting?.value) ?? DEFAULT_RETENTION_DAYS;
};

const setPageLogRetentionDays = async (days, updatedBy) => {
  const valid = parseRetentionDays(days);
  if (valid === null) throw new Error(`保存期間は${MIN_RETENTION_DAYS}〜${MAX_RETENTION_DAYS}日で指定してください`);
  await SystemSetting.findOneAndUpdate(
    { key: SETTING_KEY },
    { value: valid, updatedBy },
    { upsert: true, setDefaultsOnInsert: true }
  );
  return valid;
};

const retentionCutoff = (days, now = new Date()) => new Date(now.getTime() - days * DAY_MS);

// 保存期間を過ぎたページアクセスログを削除し、削除件数を返す
const deleteExpiredPageLogs = async ({ days, now = new Date() } = {}) => {
  const retentionDays = days ?? await getPageLogRetentionDays();
  const { deletedCount = 0 } = await Log.deleteMany({
    type: 'page',
    timestamp: { $lt: retentionCutoff(retentionDays, now) }
  });
  return { retentionDays, deletedCount };
};

module.exports = {
  DEFAULT_RETENTION_DAYS,
  MIN_RETENTION_DAYS,
  MAX_RETENTION_DAYS,
  parseRetentionDays,
  getPageLogRetentionDays,
  setPageLogRetentionDays,
  retentionCutoff,
  deleteExpiredPageLogs
};
