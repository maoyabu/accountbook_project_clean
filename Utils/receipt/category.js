// 明細に予算項目（支出項目）を割り当てる。
// 優先順位：このグループで過去に同じ商品名へ付けた項目 → AI の選択 → AI 辞書のキーワード → 「その他」

const TAX_CATEGORY = '外税';

const normalizeName = (name) => String(name || '')
  .normalize('NFKC')
  .toLowerCase()
  .replace(/[\s　・･.,、。()（）\[\]「」]/g, '')
  .replace(/[※*★☆]/g, '');

// 過去の明細（Finance.tags）から 商品名→予算項目 の対応を作る。新しいものを優先
const buildHistoryMap = (rows = [], allowed = new Set()) => {
  const map = new Map();
  rows.forEach((row) => {
    const key = normalizeName(row?.name);
    const category = String(row?.category || '');
    if (!key || !allowed.has(category) || map.has(key)) return;
    map.set(key, category);
  });
  return map;
};

const pickFallback = (allowed) => {
  if (allowed.has('その他')) return 'その他';
  const first = [...allowed].find(name => name !== TAX_CATEGORY);
  return first || '';
};

const assignCategories = (items = [], { categoryNames = [], history = new Map(), dictionary = [] } = {}) => {
  const allowed = new Set(categoryNames.filter(name => name && name !== TAX_CATEGORY));
  const fallback = pickFallback(allowed);
  const dictionaryEntries = dictionary
    .map(entry => ({ word: normalizeName(entry.word), category: entry.category }))
    .filter(entry => entry.word && allowed.has(entry.category))
    .sort((a, b) => b.word.length - a.word.length); // 長い語を優先

  return items.map((item) => {
    const key = normalizeName(item.name);
    if (history.has(key)) return { ...item, category: history.get(key), categorySource: 'history' };
    if (allowed.has(item.category)) return { ...item, categorySource: 'ai' };
    const hit = dictionaryEntries.find(entry => key.includes(entry.word));
    if (hit) return { ...item, category: hit.category, categorySource: 'dictionary' };
    return { ...item, category: fallback, categorySource: 'fallback' };
  });
};

module.exports = { TAX_CATEGORY, normalizeName, buildHistoryMap, assignCategories };
