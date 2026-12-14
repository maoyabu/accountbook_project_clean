const test = require('node:test');
const assert = require('node:assert/strict');

const { buildReceiptLines } = require('../Utils/receipt/layout');
const { parseReceiptLines, normalizeLine, extractDate } = require('../Utils/receipt/parser');
const { reconcileReceipt } = require('../Utils/receipt/reconcile');
const { assignCategories, buildHistoryMap } = require('../Utils/receipt/category');
const { analyzeReceipt } = require('../Utils/receipt/index');

// 行の配列から Vision 風の textAnnotations を作る。各行は [左の文字, 右の文字] の列。
// angleDeg で全体を傾けられる。全文（[0]）はわざと「左列をすべて→右列をすべて」の順にする
const fakeVision = (rows, { angleDeg = 0 } = {}) => {
  const rad = (angleDeg * Math.PI) / 180;
  const rot = (x, y) => ({ x: Math.round(x * Math.cos(rad) - y * Math.sin(rad)), y: Math.round(x * Math.sin(rad) + y * Math.cos(rad)) });
  const words = [];
  rows.forEach((cols, rowIndex) => {
    const y = 40 + rowIndex * 30;
    cols.forEach((text, colIndex) => {
      if (!text) return;
      let left = colIndex === 0 ? 20 : 500;
      text.split(' ').forEach((part) => {
        const width = Math.max(20, part.length * 18);
        const wordLeft = left;
        left += width + 10;
        words.push({ description: part, boundingPoly: { vertices: [rot(wordLeft, y), rot(wordLeft + width, y), rot(wordLeft + width, y + 20), rot(wordLeft, y + 20)] } });
      });
    });
  });
  const full = [...rows.map(r => r[0]), ...rows.map(r => r[1])].filter(Boolean).join('\n');
  return [{ description: full }, ...words];
};

const SUPERMARKET = [
  ['ライフ 横浜店', ''],
  ['2026年12月14日(月) 10:23', ''],
  ['牛乳 1L', '¥198※'],
  ['食パン', '¥158※'],
  ['バナナ', ''],
  ['2個 X 単98', '¥196※'],
  ['洗剤', '¥398'],
  ['値引', '-50'],
  ['小計 5点', '¥900'],
  ['(8%対象 ¥552 外税 ¥44)', ''],
  ['(10%対象 ¥348 外税 ¥34)', ''],
  ['合計', '¥978'],
  ['お預り', '¥1,000'],
  ['お釣り', '¥22'],
  ['※印は軽減税率対象', '']
];

const aiItem = (lineNo, name, amount, extra = {}) => ({
  line_no: lineNo, name, quantity: 1, unit_price: amount, amount, discount: 0, tax_rate: 0, category: '食費（食材）', confidence: 0.9, note: '', ...extra
});
const baseAi = (items, extra = {}) => ({
  store_name: 'ライフ 横浜店', date: '2026-12-14', tax_mode: 'external', items, receipt_discounts: [],
  subtotal: 900, external_taxes: [], internal_taxes: [], total: 978, warnings: [], ...extra
});

test('layout: 全文では名前と金額が離れていても、座標で同じ行にまとめる', () => {
  const lines = buildReceiptLines(fakeVision(SUPERMARKET));
  assert.match(lines[2], /^牛乳 1L\s{3}¥198※$/);
  assert.match(lines[5], /^2個 X 単98\s+¥196※$/);
  assert.equal(lines.length, SUPERMARKET.length);
});

test('layout: 画像が少し傾いていても行がずれない', () => {
  const lines = buildReceiptLines(fakeVision(SUPERMARKET, { angleDeg: 3 }));
  assert.match(lines[6], /^洗剤\s+¥398$/);
  assert.match(lines[11], /^合計\s+¥978$/);
});

test('parser: 全角や桁区切りを直し、日付・合計・小計・外税・明細候補を読む', () => {
  assert.equal(normalizeLine('ｺｰﾋｰ　１，２８０円'), 'コーヒー 1280円');
  assert.equal(extractDate(['R8.1.5 12:00']), '2026-01-05');
  assert.equal(extractDate(['26/03/09']), '2026-03-09');

  const parsed = parseReceiptLines(buildReceiptLines(fakeVision(SUPERMARKET)));
  assert.equal(parsed.date, '2026-12-14');
  assert.equal(parsed.total.value, 978);
  assert.equal(parsed.subtotal.value, 900);
  assert.equal(parsed.taxMode, 'external');
  assert.deepEqual(parsed.taxes.map(t => [t.rate, t.amount, t.kind]), [[8, 44, 'external'], [10, 34, 'external']]);
  assert.deepEqual(parsed.itemCandidates.map(c => [c.lineNo, c.amount, c.negative]), [[2, 198, false], [3, 158, false], [5, 196, false], [6, 398, false], [7, 50, true]]);
});

test('parser: 内税のレシートは内税と判断し、税額は合計に足さない', () => {
  const parsed = parseReceiptLines([
    'コンビニ', '2026/12/01', 'おにぎり 150', 'お茶 140', '合計 ¥290', '(内消費税等 ¥21)', 'お預り 300'
  ]);
  assert.equal(parsed.taxMode, 'internal');
  assert.equal(parsed.total.value, 290);
  const result = reconcileReceipt({
    ai: { ...baseAi([aiItem(2, 'おにぎり', 150), aiItem(3, 'お茶', 140)]), tax_mode: 'internal', total: 290 },
    parsed,
    lines: parsed.lines
  });
  assert.equal(result.isConsistent, true);
  assert.equal(result.externalTax, 0);
});

test('reconcile: 正しい明細なら、レシート記載の外税で合計と一致する', () => {
  const parsed = parseReceiptLines(buildReceiptLines(fakeVision(SUPERMARKET)));
  const result = reconcileReceipt({
    ai: baseAi([
      aiItem(2, '牛乳 1L', 198, { tax_rate: 8 }),
      aiItem(3, '食パン', 158, { tax_rate: 8 }),
      aiItem(4, 'バナナ', 196, { quantity: 2, unit_price: 98, tax_rate: 8 }),
      aiItem(6, '洗剤', 398, { discount: 50, tax_rate: 10, category: '日用品費' })
    ]),
    parsed,
    lines: parsed.lines
  });
  assert.equal(result.isConsistent, true);
  assert.equal(result.itemTotal, 900);
  assert.equal(result.externalTax, 78);
  assert.equal(result.taxSource, 'receipt');
  assert.equal(result.items.find(i => i.name === '洗剤').price, 348);
});

test('reconcile: AI が読み落とした商品を、金額のある行から補って合計と合わせる', () => {
  const parsed = parseReceiptLines(buildReceiptLines(fakeVision(SUPERMARKET)));
  const result = reconcileReceipt({
    ai: baseAi([
      aiItem(2, '牛乳 1L', 198, { tax_rate: 8 }),
      aiItem(4, 'バナナ', 196, { quantity: 2, unit_price: 98, tax_rate: 8 }),
      aiItem(6, '洗剤', 398, { discount: 50, tax_rate: 10 })
    ]),
    parsed,
    lines: parsed.lines
  });
  assert.equal(result.isConsistent, true);
  const recovered = result.items.find(i => i.source === 'recovered');
  assert.equal(recovered.name, '食パン');
  assert.equal(recovered.price, 158);
  assert.ok(recovered.confidence < 0.5);
});

test('reconcile: AI が値引きを見落としても、値引き行を直前の商品に反映する', () => {
  const parsed = parseReceiptLines(buildReceiptLines(fakeVision(SUPERMARKET)));
  const result = reconcileReceipt({
    ai: baseAi([
      aiItem(2, '牛乳 1L', 198, { tax_rate: 8 }),
      aiItem(3, '食パン', 158, { tax_rate: 8 }),
      aiItem(4, 'バナナ', 196, { quantity: 2, unit_price: 98, tax_rate: 8 }),
      aiItem(6, '洗剤', 398, { tax_rate: 10 })
    ]),
    parsed,
    lines: parsed.lines
  });
  assert.equal(result.isConsistent, true);
  assert.equal(result.items.find(i => i.name === '洗剤').discount, 50);
});

test('reconcile: 外税の記載がなければ税率から計算し、二重の明細は1件にする', () => {
  const lines = ['ドラッグストア', 'シャンプー 500', 'リンス 500', '小計 1000', '合計 1100'];
  const parsed = parseReceiptLines(lines);
  const result = reconcileReceipt({
    ai: baseAi([aiItem(1, 'シャンプー', 500), aiItem(1, 'シャンプー', 500), aiItem(2, 'リンス', 500)], { total: 1100, tax_mode: 'external' }),
    parsed,
    lines: parsed.lines
  });
  assert.equal(result.items.length, 2);
  assert.equal(result.isConsistent, true);
  assert.equal(result.externalTax, 100);
  assert.match(result.warnings.join(), /税率から計算/);
});

test('reconcile: どうしても合わない場合は差額と疑わしい明細を知らせる', () => {
  const lines = ['店', 'A 300', 'B 200', '合計 800'];
  const parsed = parseReceiptLines(lines);
  const result = reconcileReceipt({
    ai: baseAi([aiItem(1, 'A', 300), aiItem(2, 'B', 200)], { total: 800, tax_mode: 'internal' }),
    parsed,
    lines: parsed.lines
  });
  assert.equal(result.isConsistent, false);
  assert.equal(result.difference, 300);
  assert.match(result.warnings.join(), /300円 ずれています/);
});

test('reconcile: 金額がレシートの行にない明細は確信度を下げる', () => {
  const parsed = parseReceiptLines(['店', 'りんご 120', '合計 120']);
  const result = reconcileReceipt({ ai: baseAi([aiItem(1, 'りんご', 210)], { total: 120, tax_mode: 'internal' }), parsed, lines: parsed.lines });
  assert.ok(result.items[0].confidence <= 0.4);
  assert.match(result.items[0].note, /見つかりません/);
});

test('reconcile: 数量×単価が金額と合わない読み違いは、合計と照合される金額に合わせて直す', () => {
  const parsed = parseReceiptLines([
    '餅屋', 'だんご', '5個 X 単200 ¥1,000軽', 'オクラ', '2コX単98 ¥196', 'レギュラー 27.16L ¥4,373',
    'オイルパン ガスケット 2 264', '合計 ¥5,833'
  ]);
  const result = reconcileReceipt({
    ai: baseAi([
      aiItem(2, 'だんご', 1000, { quantity: 51, unit_price: 200 }),   // 「5個」を「51個」と読んだ
      aiItem(4, 'オクラ', 196, { quantity: 1, unit_price: 98 }),      // 個数を落とした
      aiItem(5, 'レギュラー', 4373, { quantity: 27.16, unit_price: 4373 }), // 行の金額を単価に入れた
      aiItem(6, 'オイルパン ガスケット', 528, { quantity: 2, unit_price: 264 }) // 行の合計を単価とみなした
    ], { tax_mode: 'internal', total: 5833 }),
    parsed,
    lines: parsed.lines
  });
  const [dango, okura, gas, gasket] = result.items;
  assert.deepEqual([dango.quantity, dango.unitPrice, dango.price], [5, 200, 1000]);
  assert.deepEqual([okura.quantity, okura.unitPrice, okura.price], [2, 98, 196]);
  assert.deepEqual([gas.quantity, gas.unitPrice, gas.price], [27.16, 161, 4373]);
  assert.deepEqual([gasket.quantity, gasket.unitPrice, gasket.price], [2, 132, 264]);
  assert.equal(result.isConsistent, true);
});

test('reconcile: 和暦の換算を AI が間違えても、レシートの「R 8年」から 2026 年と読む', () => {
  const parsed = parseReceiptLines(['請求書', '発行日 R 8年 9 月 26 日', '整備代金 14,300', '合計 ¥14,300']);
  assert.equal(parsed.date, '2026-09-26');
  const ai = baseAi([aiItem(2, '整備代金', 14300)], { tax_mode: 'internal', total: 14300, date: '2023-09-26' });
  assert.equal(reconcileReceipt({ ai, parsed, lines: parsed.lines }).date, '2026-09-26');
  // 月日が違うなら AI の読みを使う（レシート内の別の日付を拾っている可能性があるため）
  const ai2 = { ...ai, date: '2026-09-27' };
  assert.equal(reconcileReceipt({ ai: ai2, parsed, lines: parsed.lines }).date, '2026-09-27');
});

test('parser: OCR が年を読み違えた日付より、今日以前の新しい日付を選ぶ', () => {
  const now = new Date(2026, 11, 14);
  assert.equal(extractDate(['納品書', '2016年09月24日 18:03', '0026-00', '024西可児店 2026/09/24'], now), '2026-09-24');
  // 車検の期限（未来）や初度登録（古い）ではなく発行日を選ぶ
  assert.equal(extractDate(['発行日 R 8年 9 月 26 日', '初度R 6. 8. 9車検R 9 . 8. 8'], now), '2026-09-26');
  // 同じ日付が何度も出ればそれを選ぶ
  assert.equal(extractDate(['2026/12/01', '有効期限 2025/01/01', 'お取扱日 2026/12/01'], now), '2026-12-01');
});

test('reconcile: 部品代と技術料の 2 欄がある行で、片方だけ読んだ明細を合算する', () => {
  const parsed = parseReceiptLines([
    '請求書兼納品書', 'エアフィルター 1 6,600', 'エアコン添加剤 施工 1 10,560 2,640', 'ご請求金額 ¥19,800'
  ]);
  const result = reconcileReceipt({
    ai: baseAi([aiItem(1, 'エアフィルター', 6600), aiItem(2, 'エアコン添加剤 施工', 10560)], { tax_mode: 'internal', total: 19800 }),
    parsed,
    lines: parsed.lines
  });
  assert.equal(result.isConsistent, true);
  assert.equal(result.items[1].price, 13200);
  assert.match(result.items[1].note, /別の欄にある 2640円/);
});

test('category: 過去の同じ商品 → AI → 辞書 → その他 の順で割り当てる', () => {
  const categoryNames = ['食費（食材）', '日用品費', 'その他', '外税'];
  const history = buildHistoryMap([
    { name: '牛乳　1L', category: '食費（食材）' },
    { name: '牛乳 1L', category: '日用品費' },
    { name: '洗剤', category: '昔の項目' }
  ], new Set(categoryNames));
  const items = assignCategories([
    { name: '牛乳 1L', category: '日用品費' },
    { name: '洗剤', category: '日用品費' },
    { name: 'ティッシュ箱', category: '存在しない' },
    { name: '謎の品', category: '' }
  ], { categoryNames, history, dictionary: [{ word: 'ティッシュ', category: '日用品費' }] });
  assert.deepEqual(items.map(i => [i.category, i.categorySource]), [
    ['食費（食材）', 'history'], ['日用品費', 'ai'], ['日用品費', 'dictionary'], ['その他', 'fallback']
  ]);
});

test('analyzeReceipt: 1回目が合わなければ差額を伝えて聞き直す', async () => {
  const calls = [];
  const fakeAi = {
    extractReceipt: async ({ lines, categories }) => {
      calls.push(['extract', categories.map(c => c.name)]);
      assert.ok(lines.length > 10);
      return { model: 'm1', messages: [], schema: {}, data: baseAi([aiItem(2, '牛乳 1L', 198, { tax_rate: 8 })]) };
    },
    reviseReceipt: async ({ feedback }) => {
      calls.push(['revise', feedback]);
      return {
        model: 'm2',
        data: baseAi([
          aiItem(2, '牛乳 1L', 198, { tax_rate: 8 }),
          aiItem(3, '食パン', 158, { tax_rate: 8 }),
          aiItem(4, 'バナナ', 196, { quantity: 2, unit_price: 98, tax_rate: 8 }),
          aiItem(6, '洗剤', 398, { discount: 50, tax_rate: 10, category: '日用品費' })
        ])
      };
    }
  };
  const result = await analyzeReceipt({
    textAnnotations: fakeVision(SUPERMARKET),
    categories: [{ name: '食費（食材）' }, { name: '日用品費' }, { name: '外税' }],
    ai: fakeAi
  });
  assert.equal(calls[0][0], 'extract');
  assert.deepEqual(calls[0][1], ['食費（食材）', '日用品費']);
  assert.equal(calls[1][0], 'revise');
  assert.match(calls[1][1], /レシート合計は 978円/);
  assert.equal(result.isConsistent, true);
  assert.equal(result.items.length, 4);
  assert.deepEqual(result.attempts.map(a => [a.model, a.isConsistent]), [['m1', false], ['m2', true]]);
});

test('analyzeReceipt: AI が使えないときはルールだけで読み取る', async () => {
  const result = await analyzeReceipt({
    textAnnotations: fakeVision(SUPERMARKET),
    categories: [{ name: '食費（食材）' }, { name: 'その他' }],
    ai: { extractReceipt: async () => { throw Object.assign(new Error('quota'), { status: 429 }); } }
  });
  assert.match(result.warnings[0], /利用上限/);
  assert.equal(result.total, 978);
  assert.equal(result.isConsistent, true);
  assert.equal(result.items.find(i => i.isDiscount).price, -50);
  assert.equal(result.externalTax, 78);
});
