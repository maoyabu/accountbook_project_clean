// 一覧の表示単位：レシートから登録した明細（予算項目ごとの Finance）は、レシート 1 枚を 1 行にまとめる。
//  - groupFinanceRows：明細の配列を、並び順を保ったままレシートごとにまとめる
//  - findFinanceListRows：検索条件に合う明細を、レシートを 1 件として数えて件数・上限を適用して取り出す
const mongoose = require('mongoose');

const CATEGORY_FIELDS = { '収入': 'income_item', '支出': 'expense_item', '控除': 'dedu_item', '貯蓄': 'saving_item' };

const categoryOf = (finance) => {
  const field = CATEGORY_FIELDS[finance?.cf];
  const value = field ? finance[field] : '';
  return value && value !== 'Please Choice' ? value : '';
};

const receiptKeyOf = (finance) => {
  const receipt = finance?.receipt;
  if (!receipt) return null;
  return String(receipt._id || receipt);
};

// 戻り値の各行は、単独の明細ならその明細、レシートなら先頭の明細に
// isReceiptGroup / receiptId / receiptEntries（{ id, category, amount, user, tags }）を加え、amount を合計にしたもの
const groupFinanceRows = (finances = []) => {
  const rows = [];
  const groups = new Map();
  finances.forEach((finance) => {
    const key = receiptKeyOf(finance);
    if (!key) {
      rows.push(finance);
      return;
    }
    if (!groups.has(key)) {
      const group = { first: finance, members: [] };
      groups.set(key, group);
      rows.push(group);
    }
    groups.get(key).members.push(finance);
  });
  return rows.map((row) => {
    if (!row.members) return row;
    const { first, members } = row;
    const base = typeof first.toObject === 'function' ? first.toObject({ virtuals: false }) : { ...first };
    // populate 済みの user・group は toObject でも残るが、念のため元の値を使う
    base.user = first.user;
    base.group = first.group;
    return {
      ...base,
      isReceiptGroup: true,
      receiptId: receiptKeyOf(first),
      amount: members.reduce((sum, m) => sum + (Number(m.amount) || 0), 0),
      receiptEntries: members.map(m => ({
        id: String(m._id),
        category: categoryOf(m),
        amount: Number(m.amount) || 0,
        user: m.user,
        tags: Array.isArray(m.tags) ? m.tags.map(t => (typeof t?.toObject === 'function' ? t.toObject() : t)) : []
      }))
    };
  });
};

const groupKeyExpr = { $ifNull: ['$receipt', '$_id'] };

// sortCriteria は { date: -1 } または { update_date: -1 } など 1 項目のもの（降順）を想定
const findFinanceListRows = async (Finance, query, { sortCriteria = { date: -1 }, limit = 20, populate = [] } = {}) => {
  const [sortField] = Object.keys(sortCriteria);
  const direction = sortCriteria[sortField] === 1 ? 1 : -1;
  const pickAccumulator = direction === 1 ? '$min' : '$max';
  const [pageRows, countRows] = await Promise.all([
    Finance.aggregate([
      { $match: query },
      { $group: { _id: groupKeyExpr, sortValue: { [pickAccumulator]: `$${sortField}` }, entry: { $max: '$entry_date' }, ids: { $push: '$_id' } } },
      { $sort: { sortValue: direction, entry: direction, _id: direction } },
      { $limit: limit }
    ]),
    Finance.aggregate([
      { $match: query },
      { $group: { _id: groupKeyExpr } },
      { $count: 'count' }
    ])
  ]);
  const ids = pageRows.flatMap(row => row.ids);
  let finder = Finance.find({ _id: { $in: ids } });
  populate.forEach(p => { finder = finder.populate(p); });
  const docs = await finder;
  const byId = new Map(docs.map(doc => [String(doc._id), doc]));
  // グループの並び順に並べ、同じレシートの明細は予算項目の登録順（_id 順）にする
  const ordered = pageRows.flatMap(row => row.ids
    .map(id => byId.get(String(id)))
    .filter(Boolean)
    .sort((a, b) => String(a._id).localeCompare(String(b._id))));
  return { finances: groupFinanceRows(ordered), count: countRows[0]?.count || 0 };
};

const isValidObjectId = (value) => mongoose.Types.ObjectId.isValid(String(value || ''));

module.exports = { groupFinanceRows, findFinanceListRows, categoryOf, isValidObjectId };
