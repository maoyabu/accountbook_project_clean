// 利用者ごとの、レシート読み取りに使う AI の設定（Web 用）。
// API キーは暗号化して保存する（Utils/receipt/aiSettings.js）。画面に戻すのは末尾 4 文字だけ。
const mongoose = require('mongoose');
const { Schema } = mongoose;

const encryptedKeySchema = new Schema({
  iv: String,
  tag: String,
  data: String
}, { _id: false });

const receiptAiSettingSchema = new Schema({
  user: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
  ocr: {
    provider: { type: String, enum: ['google_vision', 'apple_vision', 'none'], default: 'google_vision' },
    apiKey: encryptedKeySchema,
    keyHint: String
  },
  analysis: {
    provider: { type: String, enum: ['openai', 'gemini', 'claude'] },
    apiKey: encryptedKeySchema,
    keyHint: String,
    model: String,
    retryModel: String
  }
}, { timestamps: true });

module.exports = mongoose.model('ReceiptAiSetting', receiptAiSettingSchema);
