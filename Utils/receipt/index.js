// レシート読み取りの全体の流れ
//  1. 文字認識の単語を座標で並べ直して行を作る（layout）。文字認識を使わない設定なら行は空
//  2. ルールで合計・小計・税・日付・明細候補を読む（parser）
//  3. 利用者が設定した AI で明細を構造化する（ai）。画像も渡す
//  4. 検算し、合わなければ読み落とし行の追加や AI への聞き直しを試す（reconcile）
//  5. 予算項目を割り当てる（category）

const { buildReceiptLines } = require('./layout');
const { parseReceiptLines } = require('./parser');
const receiptAi = require('./ai');
const { reconcileReceipt, buildRevisionFeedback } = require('./reconcile');
const { assignCategories, TAX_CATEGORY } = require('./category');

// AI が使えないときに、ルールで読んだ明細候補を AI の結果と同じ形にする
const ruleBasedResult = (parsed) => ({
  store_name: '',
  date: parsed.date || '',
  tax_mode: parsed.taxMode,
  items: parsed.itemCandidates
    .filter(c => !c.amountOnly && !c.negative)
    .map(c => ({
      line_no: c.lineNo,
      name: c.text.replace(/([-△▲])?\s*¥?\s*\d{1,7}\s*円?\s*[※*★☆軽外内非TX]{0,2}\s*\)?\s*$/, '').trim(),
      quantity: 1,
      unit_price: c.amount,
      amount: c.amount,
      discount: 0,
      tax_rate: /[※*★☆軽]/.test(c.marker || '') ? 8 : 0,
      category: '',
      confidence: 0.4,
      note: ''
    })),
  receipt_discounts: parsed.itemCandidates
    .filter(c => c.negative)
    .map(c => ({ line_no: c.lineNo, name: '値引', amount: c.amount })),
  subtotal: parsed.subtotal?.value ?? null,
  external_taxes: [],
  internal_taxes: [],
  total: parsed.total?.value ?? null,
  warnings: []
});

const aiFailureMessage = (err) => {
  if (err?.code === 'quota' || err?.code === 'insufficient_quota' || err?.status === 429) return 'AI の利用上限に達したため、簡易読み取りの結果を表示しています。契約中の AI の利用状況を確認してください。';
  if (err?.code === 'timeout') return 'AI の応答が時間内に返らなかったため、簡易読み取りの結果を表示しています。設定画面で、より速いモデル（gpt-4o-mini・gemini-3.5-flash-lite・claude-haiku-5-5 など）に変えると改善します。';
  if (err?.code === 'model_not_found') return '設定したモデルが使えなかったため、簡易読み取りの結果を表示しています。設定画面で、明細化・聞き直しのモデル名を一覧から選び直してください。';
  if (err?.code === 'invalid_api_key') return 'AI の API キーが使えなかったため、簡易読み取りの結果を表示しています。設定画面で API キーを確認してください。';
  return 'AI での読み取りに失敗したため、簡易読み取りの結果を表示しています。';
};

const analyzeReceipt = async ({
  textAnnotations,
  aiConfig = null,
  imageBuffer = null,
  categories = [],
  history = new Map(),
  dictionary = [],
  defaultTaxRate = 10,
  timeBudgetMs = 24000,
  ai = receiptAi,
  now = () => Date.now()
} = {}) => {
  const startedAt = now();
  const remaining = () => timeBudgetMs - (now() - startedAt);

  const rawLines = buildReceiptLines(textAnnotations);
  const parsed = parseReceiptLines(rawLines);
  const lines = parsed.lines;
  const aiCategories = categories.filter(c => c.name && c.name !== TAX_CATEGORY);
  const imageDataUrl = imageBuffer ? `data:image/jpeg;base64,${imageBuffer.toString('base64')}` : null;
  const attempts = [];
  const extraWarnings = [];

  let first = null;
  let reconciled;
  try {
    first = await ai.extractReceipt({ config: aiConfig, lines, categories: aiCategories, parsed, imageDataUrl, timeoutMs: Math.max(4000, remaining() - 1000) });
    reconciled = reconcileReceipt({ ai: first.data, parsed, lines, defaultRate: defaultTaxRate });
    attempts.push({ model: first.model, isConsistent: reconciled.isConsistent, difference: reconciled.difference });
  } catch (err) {
    console.error('レシートAI読み取りエラー:', err?.message || err);
    extraWarnings.push(aiFailureMessage(err));
    reconciled = reconcileReceipt({ ai: ruleBasedResult(parsed), parsed, lines, defaultRate: defaultTaxRate });
    attempts.push({ model: 'rules', isConsistent: reconciled.isConsistent, difference: reconciled.difference, error: String(err?.message || err) });
  }

  // 合わなければ、差額を伝えて 1 回だけ聞き直す（時間に余裕があるときだけ）
  if (first && !reconciled.isConsistent && reconciled.total && remaining() > 8000) {
    try {
      const second = await ai.reviseReceipt({ previous: first, feedback: buildRevisionFeedback(reconciled), timeoutMs: remaining() - 1000 });
      const revised = reconcileReceipt({ ai: second.data, parsed, lines, defaultRate: defaultTaxRate });
      attempts.push({ model: second.model, isConsistent: revised.isConsistent, difference: revised.difference });
      const better = revised.isConsistent
        || (revised.difference !== null && reconciled.difference !== null && Math.abs(revised.difference) < Math.abs(reconciled.difference));
      if (better) {
        reconciled = revised;
        if (revised.isConsistent) extraWarnings.push('1回目の読み取りが合計と合わなかったため、見直した結果を表示しています。');
      }
    } catch (err) {
      console.error('レシートAI見直しエラー:', err?.message || err);
      attempts.push({ model: 'revise', error: String(err?.message || err) });
    }
  }

  let items = assignCategories(reconciled.items, {
    categoryNames: aiCategories.map(c => c.name),
    history,
    dictionary
  });

  // 商品に結びつかない値引きは、金額がいちばん大きい予算項目にまとめる
  const totalsByCategory = new Map();
  items.filter(i => !i.isDiscount).forEach(i => totalsByCategory.set(i.category, (totalsByCategory.get(i.category) || 0) + i.price));
  const mainCategory = [...totalsByCategory.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  if (mainCategory) {
    items = items.map(i => (i.isDiscount ? { ...i, category: mainCategory, categorySource: 'discount' } : i));
  }

  return {
    ...reconciled,
    items,
    warnings: [...extraWarnings, ...reconciled.warnings],
    lines,
    attempts,
    elapsedMs: now() - startedAt
  };
};

module.exports = { analyzeReceipt, ruleBasedResult, aiFailureMessage };
