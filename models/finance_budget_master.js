const mongoose = require('mongoose');

// グループ共通の支出項目（年度ごと）。メンバーはこの中から使う項目を選ぶ
const masterItemSchema = new mongoose.Schema({
  display_order: { type: Number, required: true },
  category: { type: String, default: '' },
  item: { type: String, required: true },
  description: { type: String, default: '' }
}, { _id: false });

const budgetMasterSchema = new mongoose.Schema({
  group: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Group',
    required: true
  },
  year: {
    type: String,
    required: true
  },
  use_categories: {
    type: Boolean,
    default: false
  },
  items: [masterItemSchema],
  // 収入・控除・貯蓄の項目（上位カテゴリーは使わない）
  income_items: [masterItemSchema],
  deduction_items: [masterItemSchema],
  saving_items: [masterItemSchema],
  template_name: {
    type: String,
    default: ''
  },
  updatedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
  }
}, { timestamps: true });

budgetMasterSchema.index({ group: 1, year: 1 }, { unique: true });

module.exports = mongoose.model('FinanceBudgetMaster', budgetMasterSchema);
