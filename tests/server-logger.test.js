const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ejs = require('ejs');
const cheerio = require('cheerio');
const ServerLog = require('../models/serverLog');
const { runLoggedJob, createJobContext, deps } = require('../Utils/serverLogger');

// DB には繋がず、接続済みとみなして ServerLog.create の引数を記録する
const captureLogs = (t) => {
  const saved = [];
  t.mock.method(deps, 'isDbReady', () => true);
  t.mock.method(ServerLog, 'create', async (entry) => { saved.push(entry); return entry; });
  t.mock.method(console, 'error', () => {});
  return saved;
};

test('正常終了: 件数がサマリーになり処理時間が記録される', async (t) => {
  const saved = captureLogs(t);
  const status = await runLoggedJob('テスト処理', async (job) => {
    job.count('送信');
    job.count('送信', 2);
  }, { schedule: '0 8 * * *' });

  assert.equal(status, 'success');
  assert.equal(saved.length, 1);
  assert.equal(saved[0].kind, 'job');
  assert.equal(saved[0].name, 'テスト処理');
  assert.equal(saved[0].schedule, '0 8 * * *');
  assert.equal(saved[0].summary, '送信 3件');
  assert.equal(saved[0].errorMessage, undefined);
  assert.ok(saved[0].durationMs >= 0);
});

test('一部エラー: warn があれば warning になり詳細が残る', async (t) => {
  const saved = captureLogs(t);
  const status = await runLoggedJob('テスト処理', async (job) => {
    job.count('送信');
    job.warn('メール送信エラー', new Error('SMTP timeout'));
  });

  assert.equal(status, 'warning');
  assert.equal(saved[0].summary, '送信 1件 / エラー 1件');
  assert.deepEqual(saved[0].errorDetails, ['メール送信エラー: SMTP timeout']);
});

test('異常終了: 例外も fail も failure として記録し、例外は外へ投げない', async (t) => {
  const saved = captureLogs(t);
  assert.equal(await runLoggedJob('A', async () => { throw new Error('DB down'); }), 'failure');
  assert.equal(await runLoggedJob('B', async (job) => job.fail(new Error('集計失敗'))), 'failure');
  assert.equal(saved[0].errorMessage, 'DB down');
  assert.equal(saved[1].errorMessage, '集計失敗');
});

test('DB 未接続のときは記録しない', async (t) => {
  const saved = [];
  t.mock.method(deps, 'isDbReady', () => false);
  t.mock.method(ServerLog, 'create', async (entry) => { saved.push(entry); });
  assert.equal(await runLoggedJob('A', async () => {}), 'success');
  assert.equal(saved.length, 0);
});

test('エラー詳細は 20 件までに切り詰める', (t) => {
  t.mock.method(console, 'error', () => {});
  const job = createJobContext();
  for (let i = 0; i < 25; i += 1) job.warn(`user${i}`, '失敗');
  assert.equal(job.errorCount, 25);
  assert.equal(job.errorDetails.length, 21);
  assert.equal(job.errorDetails.at(-1), 'ほか 5 件');
});

test('管理画面: 定期処理の最終実行結果とサーバー動作履歴は別タブに表示される', async () => {
  const templatePath = path.join(__dirname, '..', 'views', 'admin', 'log.ejs');
  const failed = {
    kind: 'job', name: '日記リマインダー', status: 'failure',
    startedAt: new Date('2026-12-14T08:00:00+09:00'), durationMs: 1500,
    errorMessage: 'DB down', errorDetails: ['user1: 失敗']
  };
  const render = (activeTab) => ejs.renderFile(templatePath, {
    layout: () => {},
    loginLogs: [], pageLogs: [], actionLogs: [],
    serverLogs: [failed, { kind: 'system', name: 'サーバー起動', status: 'info', timestamp: new Date() }],
    latestJobRuns: [failed],
    serverStatus: 'all',
    activeTab,
    serverLogRetentionDays: 90
  });

  let $ = cheerio.load(await render('jobs'));
  assert.ok($('#jobs').hasClass('active'));
  assert.ok($('#jobs-tab').hasClass('active'));
  assert.ok(!$('#history').hasClass('active'));
  assert.ok(!$('#login').hasClass('active'));
  const jobsText = $('#jobs').text().replace(/\s+/g, ' ');
  assert.match(jobsText, /日記リマインダー/);
  assert.match(jobsText, /異常終了/);
  assert.match(jobsText, /1\.5秒/);
  assert.doesNotMatch(jobsText, /サーバー起動/);

  $ = cheerio.load(await render('history'));
  assert.ok($('#history').hasClass('active'));
  assert.ok($('#history-tab').hasClass('active'));
  assert.ok(!$('#jobs').hasClass('active'));
  assert.equal($('#history input[name="tab"]').val(), 'history');
  const historyText = $('#history').text().replace(/\s+/g, ' ');
  assert.match(historyText, /DB down/);
  assert.match(historyText, /サーバー起動/);
});

test('利用ログ: 日時は1行の英語表記（タイムゾーン表記なし）、アクセスページは折り返す', async () => {
  const templatePath = path.join(__dirname, '..', 'views', 'admin', 'log.ejs');
  const longPage = '/finance/list?date_from=2026-12-01&date_to=2026-12-31&' + 'x'.repeat(200);
  const html = await ejs.renderFile(templatePath, {
    layout: () => {},
    loginLogs: [], actionLogs: [],
    pageLogs: [{ timestamp: new Date('2026-12-14T02:23:31Z'), username: 'taro', page: longPage, ip: '127.0.0.1' }],
    serverLogs: [], latestJobRuns: [], serverStatus: 'all', activeTab: 'login', serverLogRetentionDays: 90
  });
  const $ = cheerio.load(html);
  const cells = $('#page tbody tr').first().find('td');
  assert.equal(cells.eq(0).text(), 'Mon Dec 14 2026 11:23:31');
  assert.ok(cells.eq(0).hasClass('text-nowrap'));
  assert.match(cells.eq(2).attr('style'), /word-break: break-all/);
});
