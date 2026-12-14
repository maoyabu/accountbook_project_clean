// グループ共通の支出項目（予算マスタ）とテンプレートの共通処理。
// DB に触らない純粋な関数だけを置く（テストしやすくするため）。

const MAX_ITEMS = 200;
const MAX_NAME_LENGTH = 40;
const MAX_DESCRIPTION_LENGTH = 200;
const DEFAULT_CATEGORY = 'その他';
const SUGGESTED_CATEGORIES = ['固定費', '変動費', '特別費', 'その他'];

const sampleRows = [
  ['固定費', '住居費', '家賃、住宅ローン、管理費・共益費'],
  ['固定費', '水道光熱費', '電気代、ガス代、水道代'],
  ['固定費', '通信費', '携帯電話料金、自宅インターネット回線'],
  ['固定費', '保険料', '生命保険、医療保険、自動車保険など'],
  ['固定費', '教育・習い事', '塾代、学校の月謝、習い事の月謝'],
  ['固定費', 'サブスク・固定費', '動画配信サービス、ジム、定期購入など'],
  ['変動費', '食費（食材）', 'スーパーでの食材購入、お米、調味料など'],
  ['変動費', '外食・カフェ', 'レストラン、居酒屋、カフェ、テイクアウト'],
  ['変動費', '日用品費', 'トイレットペーパー、洗剤、消耗品、コスメ等'],
  ['変動費', '交通費', '電車・バス代、タクシー、ガソリン代、駐車場、車の整備・車検'],
  ['変動費', '医療・健康費', '通院費、薬代、サプリメント'],
  ['変動費', '交際費・娯楽', '飲み会、友人へのプレゼント、趣味、レジャー'],
  ['変動費', '美容・衣服', '美容院、衣類、靴、クリーニング'],
  ['特別費', '旅行・帰省', '家族旅行、帰省の新幹線・宿泊代'],
  ['特別費', '税金・大型出費', '固定資産税、自動車税、家電買い替えなど'],
  ['特別費', '冠婚葬祭・大型行事', 'ご祝儀、香典、お年玉、入学祝いなど'],
  ['その他', 'その他', '分類に入らないもの']
];

const sampleIncomeRows = [
  ['給与', '毎月の給与（手取りではなく総支給額）'],
  ['賞与', '夏・冬のボーナス'],
  ['副業収入', '副業・フリーランスの収入'],
  ['児童手当', '児童手当などの公的給付'],
  ['その他収入', '分類に入らない収入']
];
const sampleDeductionRows = [
  ['所得税', '給与から天引きされる所得税'],
  ['住民税', '給与から天引きされる住民税'],
  ['健康保険', '健康保険料・介護保険料'],
  ['厚生年金', '厚生年金保険料'],
  ['雇用保険', '雇用保険料'],
  ['その他控除', '財形・社内預金・組合費など']
];
const sampleSavingRows = [
  ['先取り貯金', '給料日に別口座へ移す貯金'],
  ['積立投資', 'NISA・iDeCo などの積立'],
  ['教育資金', '子どもの進学に向けた積立'],
  ['特別費の積立', '旅行・家電買い替えなどに備える積立'],
  ['その他貯蓄', '分類に入らない貯蓄']
];
const toListRows = (rows) => rows.map(([item, description], index) => ({ display_order: index + 1, category: '', item, description }));

// テンプレートが1件も登録されていないときに利用者へ見せる組み込みサンプル
const BUILTIN_SAMPLE_TEMPLATE = Object.freeze({
  id: 'builtin-sample',
  name: '固定費・変動費・特別費で管理（サンプル）',
  description: '支出を固定費・変動費・特別費の3つに分けて管理する基本の形です。',
  use_categories: true,
  items: sampleRows.map(([category, item, description], index) => ({
    display_order: index + 1,
    category,
    item,
    description
  })),
  income_items: toListRows(sampleIncomeRows),
  deduction_items: toListRows(sampleDeductionRows),
  saving_items: toListRows(sampleSavingRows)
});

const toText = (value, maxLength) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, maxLength);

const toRowArray = (input) => {
  if (Array.isArray(input)) return input;
  if (input && typeof input === 'object') {
    return Object.keys(input)
      .sort((a, b) => Number(a) - Number(b))
      .map(key => input[key]);
  }
  return [];
};

const isChecked = (value) => {
  if (Array.isArray(value)) return value.some(isChecked);
  return value === true || value === 'on' || value === 'true' || value === '1';
};

// フォームから来た行を整える。並び順は送られた順。項目名の重複は先勝ち。
const normalizeMasterItems = (rowsInput, { useCategories = false } = {}) => {
  const seen = new Set();
  const items = [];
  for (const row of toRowArray(rowsInput)) {
    const item = toText(row?.item, MAX_NAME_LENGTH);
    if (!item || seen.has(item)) continue;
    seen.add(item);
    items.push({
      display_order: items.length + 1,
      category: useCategories ? (toText(row?.category, MAX_NAME_LENGTH) || DEFAULT_CATEGORY) : '',
      item,
      description: toText(row?.description, MAX_DESCRIPTION_LENGTH)
    });
    if (items.length >= MAX_ITEMS) break;
  }
  return items;
};

const parseUseCategories = (value) => isChecked(value);

// 上位カテゴリーごとに項目をまとめる（最初に出てきた順）
const buildCategoryGroupsFromMaster = (items = []) => {
  const map = new Map();
  items.forEach((row) => {
    const name = String(row?.category || '').trim() || DEFAULT_CATEGORY;
    if (!map.has(name)) map.set(name, []);
    map.get(name).push(row.item);
  });
  return Array.from(map.entries()).map(([name, itemNames], index) => ({
    display_order: index + 1,
    name,
    item_names: itemNames
  }));
};

// マスタがまだない年度の初期値を、これまでの支出予算と上位カテゴリー設定から作る
const legacyItemList = (itemRows = [], laCf) => normalizeMasterItems(
  [...itemRows]
    .filter(row => row?.la_cf === laCf)
    .sort((a, b) => (Number(a?.display_order) || 9999) - (Number(b?.display_order) || 9999))
    .map(row => ({ item: row.item, description: '' }))
);

const buildMasterFromLegacy = ({ budgetRows = [], categoryGroups = [], itemRows = [] } = {}) => {
  const expenseGroups = categoryGroups.filter(group => group?.target_type === '支出項目' || !group?.target_type);
  const categoryByItem = new Map();
  expenseGroups.forEach((group) => {
    (group.item_names || []).forEach((name) => {
      if (!categoryByItem.has(name)) categoryByItem.set(name, group.name);
    });
  });
  const useCategories = expenseGroups.length > 0;
  const rows = [...budgetRows]
    .sort((a, b) => (Number(a?.display_order) || 9999) - (Number(b?.display_order) || 9999))
    .map(row => ({
      item: row?.expense_item ?? row?.item,
      category: categoryByItem.get(String(row?.expense_item ?? row?.item ?? '').trim()) || '',
      description: ''
    }));
  return {
    use_categories: useCategories,
    items: normalizeMasterItems(rows, { useCategories }),
    income_items: legacyItemList(itemRows, '収入項目'),
    deduction_items: legacyItemList(itemRows, '控除項目'),
    saving_items: legacyItemList(itemRows, '貯蓄項目')
  };
};

// 個人の予算画面に出す行。マスタの項目に、本人の予算額と「使う」状態を重ねる。
// マスタから消えたが本人が予算を持っている項目は orphan として後ろに付ける。
const buildPersonalSelectionRows = ({ masterItems = [], personalRows = [], keyField = 'expense_item' } = {}) => {
  const personalMap = new Map();
  personalRows.forEach((row) => {
    const name = String(row?.[keyField] || '').trim();
    if (name && !personalMap.has(name)) personalMap.set(name, Number(row?.budget) || 0);
  });
  const hasPersonal = personalMap.size > 0;
  const masterNames = new Set();
  const rows = masterItems.map((row) => {
    masterNames.add(row.item);
    return {
      category: row.category || '',
      item: row.item,
      description: row.description || '',
      // まだ本人の予算がない場合は全項目を「使う」にしておく
      checked: hasPersonal ? personalMap.has(row.item) : true,
      budget: personalMap.get(row.item) || 0,
      orphan: false
    };
  });
  personalMap.forEach((budget, item) => {
    if (masterNames.has(item)) return;
    rows.push({ category: '', item, description: '', checked: true, budget, orphan: true });
  });
  return rows.map((row, index) => ({ ...row, display_order: index + 1 }));
};

// 個人の予算画面から送られた行のうち、チェックされたものだけを保存用に返す。
// allowedNames が渡されたら、その中の項目だけを受け付ける。
const parsePersonalSelection = (rowsInput, { allowedNames = null, keyField = 'expense_item', requireCheck = true } = {}) => {
  const seen = new Set();
  const rows = [];
  toRowArray(rowsInput).forEach((row) => {
    if (requireCheck && !isChecked(row?.use)) return;
    const item = toText(row?.[keyField], MAX_NAME_LENGTH);
    if (!item || seen.has(item)) return;
    if (allowedNames && !allowedNames.has(item)) return;
    seen.add(item);
    const budget = Number(String(row?.budget ?? '').replace(/,/g, ''));
    rows.push({
      display_order: rows.length + 1,
      [keyField]: item,
      budget: Number.isFinite(budget) ? budget : 0
    });
  });
  return rows;
};

// 保存前と保存後の項目を比べる。行に付いた元の名前（original）から名前の変更を見分ける。
const diffMasterItems = ({ previousNames = [], rowsInput, items = [] } = {}) => {
  const prev = new Set(previousNames);
  const next = new Set(items.map(row => row.item));
  const renamed = [];
  const renamedFrom = new Set();
  const renamedTo = new Set();
  toRowArray(rowsInput).forEach((row) => {
    const from = toText(row?.original, MAX_NAME_LENGTH);
    const to = toText(row?.item, MAX_NAME_LENGTH);
    if (!from || !to || from === to) return;
    if (!prev.has(from) || next.has(from) || !next.has(to) || prev.has(to)) return;
    if (renamedFrom.has(from) || renamedTo.has(to)) return;
    renamed.push({ from, to });
    renamedFrom.add(from);
    renamedTo.add(to);
  });
  return {
    renamed,
    removed: previousNames.filter(name => !next.has(name) && !renamedFrom.has(name)),
    added: items.map(row => row.item).filter(name => !prev.has(name) && !renamedTo.has(name))
  };
};

const normalizeTemplateInput = (body = {}) => {
  const useCategories = parseUseCategories(body.use_categories);
  const order = Number(body.display_order);
  return {
    name: toText(body.name, 60),
    description: toText(body.description, MAX_DESCRIPTION_LENGTH),
    use_categories: useCategories,
    display_order: Number.isInteger(order) ? order : 100,
    published: isChecked(body.published),
    items: normalizeMasterItems(body.items, { useCategories }),
    income_items: normalizeMasterItems(body.incomeItems),
    deduction_items: normalizeMasterItems(body.deduItems),
    saving_items: normalizeMasterItems(body.savingItems)
  };
};

// 画面のテンプレート選択肢。登録がなければ組み込みサンプルを出す
const toTemplateOptions = (templates = []) => {
  const simple = (rows = []) => rows.map(row => ({ item: row.item, description: row.description || '' }));
  const list = templates.map(template => ({
    id: String(template._id ?? template.id),
    name: template.name,
    description: template.description || '',
    use_categories: template.use_categories === true,
    items: (template.items || []).map(row => ({
      category: row.category || '',
      item: row.item,
      description: row.description || ''
    })),
    income_items: simple(template.income_items),
    deduction_items: simple(template.deduction_items),
    saving_items: simple(template.saving_items)
  }));
  return list.length > 0 ? list : [{
    ...BUILTIN_SAMPLE_TEMPLATE,
    income_items: simple(BUILTIN_SAMPLE_TEMPLATE.income_items),
    deduction_items: simple(BUILTIN_SAMPLE_TEMPLATE.deduction_items),
    saving_items: simple(BUILTIN_SAMPLE_TEMPLATE.saving_items)
  }];
};

module.exports = {
  MAX_ITEMS,
  DEFAULT_CATEGORY,
  SUGGESTED_CATEGORIES,
  BUILTIN_SAMPLE_TEMPLATE,
  normalizeMasterItems,
  parseUseCategories,
  buildCategoryGroupsFromMaster,
  buildMasterFromLegacy,
  buildPersonalSelectionRows,
  parsePersonalSelection,
  diffMasterItems,
  normalizeTemplateInput,
  toTemplateOptions
};
