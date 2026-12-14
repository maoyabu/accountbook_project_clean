const cron = require('node-cron');
const { runLoggedJob } = require('./serverLogger');

// 同じ時刻に動く定期処理を1分ずつずらして、同時実行で負荷が集中しないようにする。
// 登録順（= モジュールの読み込み順）で決まるため、再起動しても実行時刻は変わらない。
const MAX_STAGGER_MINUTES = 10;

const isPlainNumber = (field) => /^\d+$/.test(field);

// 時・日・月・曜日の各フィールドが同じ時刻を含みうるか。
// 両方が単一の数値で値が違うときだけ「重ならない」と判断し、範囲や間隔指定は重なるものとして扱う。
const fieldsMayOverlap = (a, b) => !(isPlainNumber(a) && isPlainNumber(b) && Number(a) !== Number(b));

const mayRunTogether = (a, b) => a.timezone === b.timezone
  && a.minute === b.minute
  && a.rest.every((field, i) => fieldsMayOverlap(field, b.rest[i]));

// 分が単一の数値のスケジュールについて、登録済みの処理と重ならない分を選ぶ。
// 毎時0分の処理も最大9分までしかずらさないので、設定した「時」の中で実行される。
const createStaggerPlanner = ({ maxStaggerMinutes = MAX_STAGGER_MINUTES } = {}) => {
  const registered = [];

  return (expression, timezone) => {
    const parts = expression.trim().split(/\s+/);
    if (parts.length !== 5 || !isPlainNumber(parts[0]) || Number(parts[0]) > 59) return expression;

    const originalMinute = Number(parts[0]);
    const rest = parts.slice(1);
    const lastMinute = Math.min(originalMinute + maxStaggerMinutes - 1, 59);

    let chosen = null;
    for (let minute = originalMinute; minute <= lastMinute; minute += 1) {
      const candidate = { timezone, minute, rest };
      if (!registered.some(job => mayRunTogether(job, candidate))) {
        chosen = candidate;
        break;
      }
    }
    if (!chosen) {
      console.warn(`⚠️ 定期処理の時刻をずらす空きがありません: ${expression} (${timezone})`);
      chosen = { timezone, minute: originalMinute, rest };
    }

    registered.push(chosen);
    return [String(chosen.minute), ...rest].join(' ');
  };
};

const planStaggeredExpression = createStaggerPlanner();

// options.name を指定すると、実行ごとに管理画面の「サーバー動作ログ」へ結果を記録する。
// その場合 task には件数・エラー報告用の job オブジェクトが渡される（Utils/serverLogger.js）。
const scheduleCron = (expression, task, options = {}) => {
  const timezone = options.timezone || 'Asia/Tokyo';
  const scheduled = planStaggeredExpression(expression, timezone);
  const runner = options.name
    ? () => runLoggedJob(options.name, task, { schedule: scheduled })
    : task;
  return cron.schedule(scheduled, runner, { ...options, timezone });
};

module.exports = { scheduleCron, createStaggerPlanner };
