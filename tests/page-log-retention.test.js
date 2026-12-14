const test = require('node:test');
const assert = require('node:assert/strict');
const SystemSetting = require('../models/systemSetting');
const Log = require('../models/log');
const {
  DEFAULT_RETENTION_DAYS, parseRetentionDays, getPageLogRetentionDays,
  setPageLogRetentionDays, retentionCutoff, deleteExpiredPageLogs
} = require('../Utils/pageLogRetention');

const lean = (value) => ({ lean: async () => value });

test('保存期間は 1〜365 の整数だけ受け付ける', () => {
  assert.equal(parseRetentionDays('180'), 180);
  assert.equal(parseRetentionDays(' 365 '), 365);
  assert.equal(parseRetentionDays(1), 1);
  for (const bad of ['0', '366', '-5', '30.5', 'abc', '', null, undefined, '1e2']) {
    assert.equal(parseRetentionDays(bad), null, String(bad));
  }
});

test('未設定や不正な保存値なら既定の180日', async (t) => {
  assert.equal(DEFAULT_RETENTION_DAYS, 180);
  const stored = [null, { value: 999 }, { value: 30 }];
  t.mock.method(SystemSetting, 'findOne', () => lean(stored.shift()));
  assert.equal(await getPageLogRetentionDays(), 180);
  assert.equal(await getPageLogRetentionDays(), 180);
  assert.equal(await getPageLogRetentionDays(), 30);
});

test('保存は範囲内のみ。範囲外はエラーで保存しない', async (t) => {
  const updates = [];
  t.mock.method(SystemSetting, 'findOneAndUpdate', async (...args) => { updates.push(args); });
  assert.equal(await setPageLogRetentionDays('200', 'admin'), 200);
  assert.deepEqual(updates[0][0], { key: 'pageLogRetentionDays' });
  assert.deepEqual(updates[0][1], { value: 200, updatedBy: 'admin' });
  await assert.rejects(() => setPageLogRetentionDays(366, 'admin'), /1〜365日/);
  assert.equal(updates.length, 1);
});

test('保存期間を過ぎたページアクセスログだけを削除する', async (t) => {
  const filters = [];
  t.mock.method(Log, 'deleteMany', async (filter) => { filters.push(filter); return { deletedCount: 42 }; });
  t.mock.method(SystemSetting, 'findOne', () => lean({ value: 90 }));
  const now = new Date('2026-12-14T04:00:00+09:00');

  assert.deepEqual(await deleteExpiredPageLogs({ now }), { retentionDays: 90, deletedCount: 42 });
  assert.deepEqual(filters[0], { type: 'page', timestamp: { $lt: retentionCutoff(90, now) } });
  assert.equal(retentionCutoff(90, now).toISOString(), '2026-09-14T19:00:00.000Z');

  await deleteExpiredPageLogs({ days: 365, now });
  assert.equal(filters[1].timestamp.$lt.toISOString(), '2025-12-13T19:00:00.000Z');
});
