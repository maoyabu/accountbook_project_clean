const mongoose = require('mongoose');

// システム管理者が登録する支出項目のテンプレート
const templateItemSchema = new mongoose.Schema({
  display_order: { type: Number, required: true },
  category: { type: String, default: '' },
  item: { type: String, required: true },
  description: { type: String, default: '' }
}, { _id: false });

const budgetTemplateSchema = new mongoose.Schema({
  name: {
    type: String,
    required: true
  },
  description: {
    type: String,
    default: ''
  },
  use_categories: {
    type: Boolean,
    default: true
  },
  items: [templateItemSchema],
  // 収入・控除・貯蓄の項目（上位カテゴリーは使わない）
  income_items: [templateItemSchema],
  deduction_items: [templateItemSchema],
  saving_items: [templateItemSchema],
  display_order: {
    type: Number,
    default: 100
  },
  published: {
    type: Boolean,
    default: true
  },
  updatedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
  }
}, { timestamps: true });

budgetTemplateSchema.index({ published: 1, display_order: 1 });

module.exports = mongoose.model('BudgetTemplate', budgetTemplateSchema);
