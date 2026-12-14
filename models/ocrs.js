const mongoose = require('mongoose');

const ocrLogSchema = new mongoose.Schema({
  content: {
    type: String,
    required: true
  },
  // 読み取りに失敗したレシートこそ原因調査に必要なので、空でも保存できるようにしている
  extracted: {
    storeName: { type: String, default: '' },
    amount: { type: String, default: '' },
    date: { type: String, default: '' }
  },
  corrected: {
    storeName: { type: String },
    amount: { type: String },
    date: { type: String },
    tags: [{
      name: { type: String },
      category: { type: String }, // 最終的にマッピングされたカテゴリ
      gptCategory: { type: String }, // GPTが返した元のカテゴリ
      price: { type: Number }
    }]
  },
  // 読み取りの詳細（行・検算結果・AI の試行など）。精度の調査用
  analysis: {
    type: mongoose.Schema.Types.Mixed
  },
  group: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Group'
  },
  createdAt: {
    type: Date,
    default: Date.now
  }
});

module.exports = mongoose.model('OCRLog', ocrLogSchema);
