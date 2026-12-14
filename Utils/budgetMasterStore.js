// グループ共通の予算項目（支出・収入・控除・貯蓄。年度ごと）を読む。
// 保存前の年度は、これまでの予算（支出予算・収入/控除/貯蓄項目・上位カテゴリー設定）から作る（この時点では保存しない）。
// Web の予算設定・レシート読み取りと、iOS 向け API の両方から使う。
const Budget = require('../models/finance_ex_budget');
const Items = require('../models/finance_items');
const FinanceItemCategoryGroup = require('../models/finance_item_category_group');
const FinanceBudgetMaster = require('../models/finance_budget_master');
const { buildMasterFromLegacy } = require('./budgetMaster');

const sortByOrder = (rows = []) => [...rows].sort((a, b) => a.display_order - b.display_order);
const MASTER_ITEM_LA_CFS = ['収入項目', '控除項目', '貯蓄項目'];
const loadBudgetMaster = async (groupId, year) => {
  const yearStr = String(year);
  const [saved, budgetRows, itemRows, categoryGroups] = await Promise.all([
    FinanceBudgetMaster.findOne({ group: groupId, year: yearStr }).lean(),
    Budget.find({ group: groupId, year: yearStr }).sort({ display_order: 1 }).lean(),
    Items.find({ group: groupId, year: yearStr, la_cf: { $in: MASTER_ITEM_LA_CFS } }).sort({ display_order: 1 }).lean(),
    FinanceItemCategoryGroup.find({ group: groupId, year: yearStr, target_type: '支出項目' }).sort({ display_order: 1 }).lean()
  ]);
  const legacy = buildMasterFromLegacy({ budgetRows, categoryGroups, itemRows });
  if (saved) {
    return {
      saved: true,
      source: 'saved',
      use_categories: saved.use_categories === true,
      template_name: saved.template_name || '',
      updatedAt: saved.updatedAt || null,
      items: sortByOrder(saved.items),
      // 収入・控除を項目化する前に保存した年度は、これまでの収入・控除項目を使う
      income_items: saved.income_items?.length ? sortByOrder(saved.income_items) : legacy.income_items,
      deduction_items: saved.deduction_items?.length ? sortByOrder(saved.deduction_items) : legacy.deduction_items,
      saving_items: saved.saving_items?.length ? sortByOrder(saved.saving_items) : legacy.saving_items
    };
  }
  if (budgetRows.length > 0 || itemRows.length > 0) {
    return { saved: false, source: 'legacy', template_name: '', updatedAt: null, ...legacy };
  }
  return { saved: false, source: 'empty', template_name: '', updatedAt: null, use_categories: false, items: [], income_items: [], deduction_items: [], saving_items: [] };
};


module.exports = { loadBudgetMaster, MASTER_ITEM_LA_CFS, sortByOrder };
