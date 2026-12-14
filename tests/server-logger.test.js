const test = require('node:test');
const assert = require('node:assert/strict');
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
