const mongoose = require('mongoose');
const Schema = mongoose.Schema;

// サーバー側の動作ログ（定期処理の実行結果・サーバー起動・サーバーエラー）
const RETENTION_DAYS = 90;

const serverLogSchema = new Schema({
  // job: 定期処理 / system: サーバー起動など / error: リクエスト処理中のサーバーエラー
  kind: {
    type: String,
    enum: ['job', 'system', 'error'],
    required: true
  },
  name: { type: String, required: true },
  // success: 正常終了 / warning: 一部エラーありで終了 / failure: 異常終了 / info: 記録のみ
  status: {
    type: String,
    enum: ['success', 'warning', 'failure', 'info'],
    required: true
  },
  schedule: String,
  startedAt: Date,
  finishedAt: Date,
  durationMs: Number,
  summary: String,
  errorMessage: String,
  errorDetails: [String],

  // error のときのリクエスト情報
  method: String,
  path: String,
  username: String,
  ip: String,

  timestamp: { type: Date, default: Date.now }
});

// 古いログは自動削除する
serverLogSchema.index({ timestamp: 1 }, { expireAfterSeconds: RETENTION_DAYS * 24 * 60 * 60 });
serverLogSchema.index({ kind: 1, name: 1, timestamp: -1 });

module.exports = mongoose.model('ServerLog', serverLogSchema);
module.exports.RETENTION_DAYS = RETENTION_DAYS;
