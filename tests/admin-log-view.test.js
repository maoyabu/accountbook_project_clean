const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ejs = require('ejs');
const cheerio = require('cheerio');
const {
  LOG_TABS, parseLogFilters, resolveActiveTab, isFiltered, toQueryString, hiddenFieldsExcept
} = require('../Utils/logFilters');

const templatePath = path.join(__dirname, '..', 'views', 'admin', 'log.ejs');

// routes/admin.js の /admin/logs と同じ形のデータで描画する
const render = (query = {}, data = {}) => {
  const filters = parseLogFilters(query);
  return ejs.renderFile(templatePath, {
    layout: () => {},
    loginLogs: [], pageLogs: [], actionLogs: [], serverLogs: [], latestJobRuns: [],
    counts: { login: 0, page: 0, action: 0, history: 0 },
    limit: 200,
    actionNames: ['登録', '削除'],
    filters,
    activeTab: resolveActiveTab(query),
    filterUrls: Object.fromEntries(LOG_TABS.map(tab => [tab, {
      clear: `/admin/logs${toQueryString(filters, { tab, omitTab: tab })}`,
      hidden: hiddenFieldsExcept(filters, tab),
      active: isFiltered(filters[tab])
    }])),
    serverLogRetentionDays: 90,
    pageLogRetention: { days: 180, min: 1, max: 365 },
    ...data
  }).then(html => cheerio.load(html));
};

test('定期処理の最終実行結果とサーバー動作履歴は別タブに表示される', async () => {
  const failed = {
    kind: 'job', name: '日記リマインダー', status: 'failure',
    startedAt: new Date('2026-12-14T08:00:00+09:00'), durationMs: 1500,
    errorMessage: 'DB down', errorDetails: ['user1: 失敗']
  };
  const data = {
    serverLogs: [failed, { kind: 'system', name: 'サーバー起動', status: 'info', timestamp: new Date() }],
    latestJobRuns: [failed],
    counts: { login: 0, page: 0, action: 0, history: 2 }
  };

  let $ = await render({ tab: 'jobs' }, data);
  assert.ok($('#jobs').hasClass('active'));
  assert.ok($('#jobs-tab').hasClass('active'));
  assert.ok(!$('#history').hasClass('active'));
  assert.ok(!$('#login').hasClass('active'));
  const jobsText = $('#jobs').text().replace(/\s+/g, ' ');
  assert.match(jobsText, /日記リマインダー/);
  assert.match(jobsText, /異常終了/);
  assert.match(jobsText, /1\.5秒/);
  assert.doesNotMatch(jobsText, /サーバー起動/);

  $ = await render({ tab: 'history' }, data);
  assert.ok($('#history').hasClass('active'));
  assert.ok(!$('#jobs').hasClass('active'));
  const historyText = $('#history').text().replace(/\s+/g, ' ');
  assert.match(historyText, /DB down/);
  assert.match(historyText, /サーバー起動/);
  assert.match(historyText, /該当 2件/);
});

test('ページアクセス: 日時は1行の英語表記（タイムゾーン表記なし）、アクセスページは折り返す', async () => {
  const longPage = '/finance/list?date_from=2026-12-01&date_to=2026-12-31&' + 'x'.repeat(200);
  const $ = await render({}, {
    pageLogs: [{ timestamp: new Date('2026-12-14T02:23:31Z'), username: 'taro', page: longPage, ip: '127.0.0.1' }],
    counts: { login: 0, page: 1, action: 0, history: 0 }
  });
  const cells = $('#page tbody tr').first().find('td');
  assert.equal(cells.eq(0).text(), 'Mon Dec 14 2026 11:23:31');
  assert.ok(cells.eq(0).hasClass('text-nowrap'));
  assert.match(cells.eq(2).attr('style'), /word-break: break-all/);
});

test('すべてのタブに検索フォームがあり、送信先のタブを指定している', async () => {
  const $ = await render();
  for (const tab of LOG_TABS) {
    const form = $(`#${tab} form.log-filter`);
    assert.equal(form.length, 1, tab);
    assert.equal(form.attr('method'), 'get');
    assert.equal(form.find('input[name="tab"]').val(), tab);
  }
});

test('検索条件を入力欄に残し、件数・絞り込み中マーク・クリアを表示する', async () => {
  const $ = await render(
    { tab: 'page', page_q: '/finance', page_from: '2026-12-01', login_result: 'failure' },
    { counts: { login: 3, page: 1234, action: 0, history: 0 } }
  );
  assert.ok($('#page').hasClass('active'));
  assert.equal($('#page_q').val(), '/finance');
  assert.equal($('#page_from').val(), '2026-12-01');
  assert.match($('#page').text(), /該当 1,234件（新しい順に200件を表示）/);
  assert.equal($('#page-tab .fa-filter').length, 1);
  assert.equal($('#login-tab .fa-filter').length, 1);
  assert.equal($('#action-tab .fa-filter').length, 0);

  // ページアクセスで検索してもログイン履歴の条件は引き継ぐ
  assert.equal($('#page form input[name="login_result"]').val(), 'failure');
  // クリアはこのタブの条件だけを外す
  const clear = $('#page form a').attr('href');
  assert.match(clear, /login_result=failure/);
  assert.doesNotMatch(clear, /page_q/);
  assert.match(clear, /tab=page/);
  assert.equal($('#action form a').length, 0);
});

test('アクションの選択肢と、選択中の値', async () => {
  const $ = await render({ tab: 'action', action_action: '削除' });
  const options = $('#action_action option').map((_, el) => $(el).val()).get();
  assert.deepEqual(options, ['', '登録', '削除']);
  assert.equal($('#action_action option:selected').val(), '削除');
});

test('ページアクセス: 保存期間の設定欄（1〜365日、現在値）と自動削除の案内', async () => {
  const $ = await render({ tab: 'page' }, { pageLogRetention: { days: 90, min: 1, max: 365 } });
  const form = $('#pageRetentionForm');
  assert.equal(form.attr('method'), 'post');
  assert.equal(form.attr('action'), '/admin/logs/page-retention');
  const input = form.find('input[name="retentionDays"]');
  assert.equal(input.val(), '90');
  assert.equal(input.attr('min'), '1');
  assert.equal(input.attr('max'), '365');
  assert.match($('#page').text(), /90日より古い記録は毎日4時に自動削除/);
});
