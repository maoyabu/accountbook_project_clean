const mongoose = require('mongoose');
const ServerLog = require('../models/serverLog');

const MAX_ERROR_DETAILS = 20;

const errorText = (err) => {
  if (!err) return '不明なエラー';
  if (typeof err === 'string') return err;
  return err.message || String(err);
};

// テストで差し替えられるように関数をまとめておく
const deps = {
  isDbReady: () => mongoose.connection.readyState === 1
};

// DB未接続のときに書き込むとバッファ待ちで処理が止まるため、接続中のときだけ記録する
const saveServerLog = async (entry) => {
  if (!deps.isDbReady()) return null;
  try {
    return await ServerLog.create(entry);
  } catch (err) {
    console.error('サーバー動作ログの記録に失敗:', err);
    return null;
  }
};

// 定期処理の中から件数や個別エラーを報告するためのオブジェクト
const createJobContext = () => {
  const counts = new Map();
  const errorDetails = [];
  let errorCount = 0;
  let failure = null;

  return {
    // 処理件数を数える（例: job.count('送信')）
    count(label, amount = 1) {
      counts.set(label, (counts.get(label) || 0) + amount);
    },
    // 処理は続けるが一部でエラーになったもの（ステータスは「一部エラー」）
    warn(label, err) {
      console.error(`${label}:`, err);
      errorCount += 1;
      if (errorDetails.length < MAX_ERROR_DETAILS) {
        errorDetails.push(`${label}: ${errorText(err)}`);
      }
    },
    // 処理全体が失敗したもの（ステータスは「異常終了」）
    fail(err) {
      console.error('定期処理エラー:', err);
      failure = err || new Error('不明なエラー');
    },
    get failure() { return failure; },
    get errorCount() { return errorCount; },
    get errorDetails() {
      const hidden = errorCount - errorDetails.length;
      return hidden > 0 ? [...errorDetails, `ほか ${hidden} 件`] : [...errorDetails];
    },
    get summary() {
      const parts = Array.from(counts, ([label, n]) => `${label} ${n}件`);
      if (errorCount > 0) parts.push(`エラー ${errorCount}件`);
      return parts.join(' / ');
    }
  };
};

// 定期処理を実行し、開始・終了時刻と結果を記録する。例外は呼び出し元へ投げない。
const runLoggedJob = async (name, task, { schedule } = {}) => {
  const startedAt = new Date();
  const job = createJobContext();
  let thrown = null;

  try {
    await task(job);
  } catch (err) {
    thrown = err;
    console.error(`❌ 定期処理「${name}」が異常終了:`, err);
  }

  const finishedAt = new Date();
  const failure = thrown || job.failure;
  const status = failure ? 'failure' : (job.errorCount > 0 ? 'warning' : 'success');

  await saveServerLog({
    kind: 'job',
    name,
    status,
    schedule,
    startedAt,
    finishedAt,
    durationMs: finishedAt - startedAt,
    summary: job.summary,
    errorMessage: failure ? errorText(failure) : undefined,
    errorDetails: job.errorDetails,
    timestamp: startedAt
  });

  return status;
};

// サーバー起動やサーバーエラーなど、単発の出来事を記録する
const recordServerEvent = ({ kind = 'system', name, status = 'info', summary, error, req } = {}) => saveServerLog({
  kind,
  name,
  status,
  summary,
  errorMessage: error ? errorText(error) : undefined,
  method: req?.method,
  path: req?.originalUrl,
  username: req?.user?.username,
  ip: req?.ip
});

module.exports = { runLoggedJob, recordServerEvent, createJobContext, deps };
