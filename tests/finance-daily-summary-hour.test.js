const test = require('node:test');
const assert = require('node:assert/strict');
const FinanceUser = require('../models/users');
const { sendFinanceDailySummaries, getTokyoDateParts } = require('../Utils/financeDailySummary');

const captureQuery = (t) => {
  const queries = [];
  t.mock.method(FinanceUser, 'find', (query) => {
    queries.push(query);
    return { select: () => ({ lean: async () => [] }) };
  });
  return queries;
};

test('家計簿入力サマリーは日本時間の「時」で対象ユーザーを探す（分に関係なく再試行できる）', async (t) => {
  const queries = captureQuery(t);
  await sendFinanceDailySummaries({ now: new Date('2026-12-14T08:00:00+09:00') });
  await sendFinanceDailySummaries({ now: new Date('2026-12-14T08:50:00+09:00') });
  await sendFinanceDailySummaries({ now: new Date('2026-12-13T23:10:00Z') }); // 日本時間 8:10
  assert.deepEqual(queries.map(q => q.financeDailySummaryHour), [8, 8, 8]);
});

test('getTokyoDateParts はサーバーのタイムゾーンに関係なく日本時間の時を返す', () => {
  assert.equal(getTokyoDateParts(new Date('2026-12-13T23:05:00Z')).hour, 8);
  assert.equal(getTokyoDateParts(new Date('2026-12-14T15:00:00Z')).hour, 0);
});
