const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseLogFilters, resolveActiveTab, buildLoginQuery, buildPageQuery, buildActionQuery,
  buildJobsMatch, buildHistoryQuery, isFiltered, toQueryString, hiddenFieldsExcept
} = require('../Utils/logFilters');

test('不正な値は無視する（日付形式・選択肢以外・文字列以外）', () => {
  const f = parseLogFilters({
    login_q: '  taro  ', login_from: '2026/12/01', login_to: '2026-12-31', login_result: 'maybe',
    page_q: ['a', 'b'], history_status: 'x', history_kind: 'job', jobs_status: 'warning'
  });
  assert.deepEqual(f.login, { q: 'taro', from: '', to: '2026-12-31', result: '' });
  assert.equal(f.page.q, '');
  assert.equal(f.history.status, '');
  assert.equal(f.history.kind, 'job');
  assert.equal(f.jobs.status, 'warning');
  assert.equal(parseLogFilters({ login_q: 'x'.repeat(500) }).login.q.length, 100);
});

test('以前のリンク（tab=server / serverStatus=problem）にも対応する', () => {
  assert.equal(resolveActiveTab({ tab: 'server' }), 'jobs');
  assert.equal(resolveActiveTab({ serverStatus: 'problem' }), 'history');
  assert.equal(parseLogFilters({ serverStatus: 'problem' }).history.status, 'problem');
  assert.equal(resolveActiveTab({ tab: 'page' }), 'page');
  assert.equal(resolveActiveTab({ tab: 'evil' }), 'login');
});

test('条件なしなら種別だけで検索する', () => {
  const f = parseLogFilters({});
  assert.deepEqual(buildLoginQuery(f.login), { type: 'login' });
  assert.deepEqual(buildPageQuery(f.page), { type: 'page' });
  assert.deepEqual(buildActionQuery(f.action), { type: 'action' });
  assert.deepEqual(buildJobsMatch(f.jobs), { kind: 'job' });
  assert.deepEqual(buildHistoryQuery(f.history), {});
  assert.equal(isFiltered(f.login), false);
});

test('キーワードは空白区切りの AND、各語はいずれかの項目に部分一致（正規表現は無効化）', () => {
  const q = buildPageQuery(parseLogFilters({ page_q: 'taro  /finance?x=(1)' }).page);
  const [base, words] = q.$and;
  assert.deepEqual(base, { type: 'page' });
  assert.equal(words.$and.length, 2);
  const second = words.$and[1].$or;
  assert.deepEqual(second.map(c => Object.keys(c)[0]), ['username', 'page', 'ip']);
  const re = second[1].page;
  assert.ok(re.test('/FINANCE?x=(1)&y'));
  assert.ok(!re.test('/financeAx=(1)'));
});

test('日付は日本時間の日付として、終了日はその日の終わりまで含める', () => {
  const q = buildLoginQuery(parseLogFilters({ login_from: '2026-12-01', login_to: '2026-12-14' }).login);
  const range = q.$and[1].timestamp;
  assert.equal(range.$gte.toISOString(), '2026-11-30T15:00:00.000Z');
  assert.equal(range.$lt.toISOString(), '2026-12-14T15:00:00.000Z');
});

test('ログイン結果・アクション・定期処理結果・履歴の種別と結果', () => {
  assert.deepEqual(buildLoginQuery(parseLogFilters({ login_result: 'success' }).login).$and[1], { success: true });
  assert.deepEqual(buildLoginQuery(parseLogFilters({ login_result: 'failure' }).login).$and[1], { success: { $ne: true } });
  assert.deepEqual(buildActionQuery(parseLogFilters({ action_action: '削除' }).action).$and[1], { action: '削除' });
  assert.deepEqual(buildJobsMatch(parseLogFilters({ jobs_status: 'failure' }).jobs), { $and: [{ kind: 'job' }, { status: 'failure' }] });
  assert.deepEqual(
    buildHistoryQuery(parseLogFilters({ history_kind: 'error', history_status: 'problem' }).history),
    { $and: [{ kind: 'error' }, { status: { $in: ['failure', 'warning'] } }] }
  );
});

test('URL とフォームの hidden 項目で他のタブの条件を引き継ぐ', () => {
  const f = parseLogFilters({ login_q: 'taro', page_q: '/asset', history_status: 'problem' });
  assert.equal(toQueryString(f, { tab: 'page', omitTab: 'page' }), '?tab=page&login_q=taro&history_status=problem');
  assert.deepEqual(hiddenFieldsExcept(f, 'login'), [
    { name: 'page_q', value: '/asset' },
    { name: 'history_status', value: 'problem' }
  ]);
});
