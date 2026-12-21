// レシート（読み取って登録した 1 枚分）。
// 家計簿明細（Finance）は予算の集計のため予算項目ごとに作り、receipt でこのレシートに紐付ける。
const mongoose = require('mongoose');

const receiptSchema = new mongoose.Schema({
  group: { type: mongoose.Schema.Types.ObjectId, ref: 'Group', required: true, index: true },
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  date: { type: Date, required: true },
  storeName: { type: String, default: '' },
  total: { type: Number, required: true },
  externalTax: { type: Number, default: 0 },
  payment_type: { type: String, required: true },
  memo: { type: String, default: '' },
  entry_date: { type: Date, default: Date.now }
});

module.exports = mongoose.model('Receipt', receiptSchema);
