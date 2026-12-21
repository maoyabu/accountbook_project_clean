// レシートの読み取りと保存（Web の画面と iOS 向け API で共通）
//  - loadReceiptCategoryList：明細に割り当てる予算項目（その年度のグループ共通の支出項目）
//  - analyzeReceiptFile：画像 → 文字認識（利用者の設定）→ analyzeReceipt（利用者の AI）→ OCR ログ
//    AI を設定していない利用者は読み取れない（サーバーの環境変数のキーは使わない）
//  - saveReceipt：明細を検証・検算し、レシート（Receipt）を 1 件保存する。updateReceipt はその編集版
//    予算の集計のため、家計簿明細は予算項目ごとに作ってレシートに紐付ける（外税は「外税」項目で別に 1 件）
const fs = require('fs');
const mongoose = require('mongoose');
const Finance = require('../../models/finance');
const Receipt = require('../../models/receipt');
const OCRLog = require('../../models/ocrs');
const Group = require('../../models/groups');
const DictEntry = require('../../models/dictentry');
const { loadBudgetMaster } = require('../budgetMasterStore');
const { normalizeFiscalStartMonth, getFiscalYearForDate } = require('../fiscalYear');
const { analyzeReceipt, aiFailureMessage } = require('./index');
const { recognizeText, fromClientWords } = require('./ocr');
const sharp = require('sharp');
const { loadReceiptAiConfig } = require('./aiSettings');
const { prepareReceiptImage, prepareAiImage } = require('./image');
const { buildHistoryMap } = require('./category');

const RECEIPT_TAX_CATEGORY = '外税';
const MAX_RECEIPT_ITEMS = 300;
// 予算項目をまだ設定していないグループ向けの、以前からの支出項目
const LEGACY_EXPENSE_ITEMS = [
  '副食物費', '主食費1', '主食費2', '調味料', '光熱費', '住宅・家具費',
  '衣服費', '教育費', '交際費', '教養費', '娯楽費', '保険・衛生費',
  '職業費', '特別費', '公共費', '車関連費', '通信費'
];

// Heroku は 30 秒で接続を切るので、画像の変換・文字認識・AI をすべてこの時間に収める
const REQUEST_BUDGET_MS = 27000;
const OCR_TIMEOUT_MS = 12000;
// 文字認識のあと、ログの保存と応答に残しておく時間
const RESPONSE_RESERVE_MS = 1500;

const AI_NOT_CONFIGURED = {
  success: false,
  error: 'ai_not_configured',
  message: 'レシートからの読み取りを使うには、設定画面で「文字認識」と「明細化」に使う AI と API キーを登録してください。'
};

const ocrFailureBody = (err) => {
  if (err?.code === 'invalid_api_key') {
    return { success: false, error: 'ocr_invalid_key', message: '文字認識（Google Cloud Vision）の API キーが使えませんでした。設定画面でキーと、Cloud Vision API が有効になっているかを確認してください。' };
  }
  if (err?.code === 'quota') {
    return { success: false, error: 'ocr_quota', message: '文字認識（Google Cloud Vision）の利用上限に達しました。Google Cloud の利用状況を確認してください。' };
  }
  return { success: false, error: 'ocr_failed', message: '文字認識に失敗しました。時間をおいてもう一度お試しください。' };
};

const getGroupFiscalStartMonth = async (groupId) => {
  if (!groupId || !mongoose.Types.ObjectId.isValid(String(groupId))) return 1;
  const group = await Group.findById(groupId).select('financeFiscalStartMonth').lean();
  return normalizeFiscalStartMonth(group?.financeFiscalStartMonth);
};

const fiscalYearOf = (date, startMonth) => getFiscalYearForDate(date, startMonth) ?? date.getFullYear();

const loadReceiptCategoryList = async (groupId, year) => {
  const master = await loadBudgetMaster(groupId, year);
  let categories = master.items.map(row => ({
    name: row.item,
    group: master.use_categories ? (row.category || '') : '',
    description: row.description || ''
  }));
  if (categories.length === 0) {
    categories = LEGACY_EXPENSE_ITEMS.map(name => ({ name, group: '', description: '' }));
  }
  return {
    useCategories: master.use_categories === true && categories.some(c => c.group),
    categories: categories.filter(c => c.name !== RECEIPT_TAX_CATEGORY)
  };
};

const loadReceiptCategories = async (groupId, year) => (await loadReceiptCategoryList(groupId, year)).categories;

// このグループで過去に明細へ付けた予算項目（商品名 → 予算項目）
const loadReceiptHistory = async (groupId, categoryNames) => {
  if (!mongoose.Types.ObjectId.isValid(String(groupId))) return new Map();
  const rows = await Finance.aggregate([
    { $match: { group: new mongoose.Types.ObjectId(String(groupId)), 'tags.0': { $exists: true } } },
    { $sort: { date: -1, _id: -1 } },
    { $limit: 3000 },
    { $unwind: '$tags' },
    { $project: { _id: 0, name: '$tags.name', category: '$tags.category' } }
  ]);
  return buildHistoryMap(rows, new Set(categoryNames));
};

const toAnalyzeResponse = (result) => ({
  success: true,
  storeName: result.storeName,
  date: result.date,
  amount: result.total,
  taxMode: result.taxMode,
  externalTax: result.externalTax,
  taxBreakdown: result.taxBreakdown,
  taxSourceLabel: result.taxSourceLabel,
  items: result.items.map(item => ({
    name: item.name,
    quantity: item.quantity,
    unitPrice: item.unitPrice,
    amount: item.amount,
    discount: item.discount,
    price: item.price,
    taxRate: item.taxRate,
    category: item.category,
    categorySource: item.categorySource,
    confidence: item.confidence,
    note: item.note,
    source: item.source,
    isDiscount: Boolean(item.isDiscount)
  })),
  itemTotal: result.itemTotal,
  computedTotal: result.computedTotal,
  difference: result.difference,
  isConsistent: result.isConsistent,
  warnings: result.warnings,
  lines: result.lines
});

// 画像ファイルを読み取る。アップロードされたファイルは必ず消す。
// 戻り値は { status, body }（body は画面・API にそのまま返す JSON）
const analyzeReceiptFile = async ({
  filePath,
  groupId,
  userId,
  source = 'web',
  // iOS アプリが Apple Vision で読み取った単語（[{ text, x, y, w, h }]、0〜1 の割合）。Web では使わない
  clientOcrWords = null,
  analyze = analyzeReceipt,
  loadConfig = loadReceiptAiConfig,
  ocr = recognizeText,
  loadCategories = async (id) => loadReceiptCategories(id, fiscalYearOf(new Date(), await getGroupFiscalStartMonth(id))),
  loadHistory = loadReceiptHistory,
  loadDictionary = () => DictEntry.find({}).select('word category').lean(),
  now = () => Date.now()
}) => {
  const startedAt = now();
  const remaining = () => REQUEST_BUDGET_MS - (now() - startedAt);
  const cleanup = () => { if (filePath) fs.unlink(filePath, () => {}); };
  let aiConfig;
  try {
    aiConfig = await loadConfig(userId, { platform: source === 'api' ? 'ios' : 'web' });
  } catch (err) {
    console.error('レシートAI設定の読み込みに失敗:', err);
    aiConfig = null;
  }
  if (!aiConfig) {
    cleanup();
    return { status: 403, body: AI_NOT_CONFIGURED };
  }
  if (!filePath) {
    return { status: 400, body: { success: false, error: 'missing_image', message: 'レシート画像が見つかりません' } };
  }

  let imageBuffer;
  try {
    imageBuffer = await prepareReceiptImage(filePath);
  } catch (err) {
    console.error('❌ レシート画像の変換に失敗:', err);
    return { status: 400, body: { success: false, error: 'invalid_image', message: '画像を読み込めませんでした。JPEG・PNG・HEIC の画像を指定してください。' } };
  } finally {
    cleanup();
  }

  try {
    const categories = await loadCategories(groupId);
    const categoryNames = categories.map(c => c.name);
    // Apple Vision：端末で読み取った単語を、サーバーで整えた画像の大きさに合わせる。
    // 単語が送られてこない（古いアプリなど）ときは、文字認識なしで読み取る
    let ocrProvider = aiConfig.ocr.provider;
    let readText;
    if (ocrProvider === 'apple_vision') {
      const words = Array.isArray(clientOcrWords) ? clientOcrWords : [];
      if (words.length === 0) {
        ocrProvider = 'none';
        readText = Promise.resolve([]);
      } else {
        readText = sharp(imageBuffer).metadata().then(({ width, height }) => fromClientWords(words, { width, height }));
      }
    } else {
      readText = ocr({ provider: ocrProvider, apiKey: aiConfig.ocr.apiKey, imageBuffer, timeoutMs: Math.min(OCR_TIMEOUT_MS, remaining() - 8000) });
    }
    const [ocrResult, history, dictionary] = await Promise.all([
      readText.then(textAnnotations => ({ textAnnotations }), error => ({ error })),
      loadHistory(groupId, categoryNames),
      loadDictionary()
    ]);
    if (ocrResult.error) {
      console.error('レシート文字認識エラー:', ocrResult.error?.message || ocrResult.error);
      return { status: 200, body: ocrFailureBody(ocrResult.error) };
    }
    const textAnnotations = ocrResult.textAnnotations || [];
    const ocrText = textAnnotations[0]?.description || '';
    const usesOcr = ocrProvider !== 'none';
    if (usesOcr && !ocrText.trim()) {
      return { status: 200, body: { success: false, error: 'no_text', message: '文字を読み取れませんでした。明るい場所で、レシート全体が入るように撮影してください。' } };
    }

    // AI にはレシートの部分だけを切り出した画像を渡す（文字が大きくなり、処理も速くなる）
    const aiImage = await prepareAiImage(imageBuffer, textAnnotations).catch((err) => {
      console.error('AI 用画像の切り出しに失敗:', err.message);
      return imageBuffer;
    });
    const result = await analyze({
      textAnnotations,
      imageBuffer: aiImage,
      categories,
      history,
      dictionary,
      aiConfig: aiConfig.analysis,
      timeBudgetMs: remaining() - RESPONSE_RESERVE_MS
    });
    // 文字認識を使わない設定では、AI が失敗すると読み取れたものが何もない
    if (!usesOcr && result.attempts?.[0]?.model === 'rules') {
      return { status: 200, body: { success: false, error: 'analyze_failed', message: result.warnings?.[0] || aiFailureMessage(null) } };
    }

    try {
      await OCRLog.create({
        content: ocrText || '（文字認識なし）',
        group: mongoose.Types.ObjectId.isValid(String(groupId)) ? groupId : undefined,
        extracted: {
          storeName: result.storeName || '',
          amount: result.total ? String(result.total) : '',
          date: result.date || ''
        },
        corrected: {
          storeName: result.storeName,
          amount: result.total ? String(result.total) : '',
          date: result.date,
          tags: result.items.map(item => ({ name: item.name, category: item.category, gptCategory: item.categorySource, price: item.price }))
        },
        analysis: {
          source,
          ocrProvider,
          analysisProvider: aiConfig.analysis.provider,
          lines: result.lines,
          items: result.items,
          taxMode: result.taxMode,
          externalTax: result.externalTax,
          taxSource: result.taxSource,
          itemTotal: result.itemTotal,
          total: result.total,
          difference: result.difference,
          isConsistent: result.isConsistent,
          warnings: result.warnings,
          attempts: result.attempts,
          elapsedMs: result.elapsedMs
        }
      });
    } catch (logErr) {
      console.error('OCRログの保存に失敗:', logErr.message);
    }

    return { status: 200, body: toAnalyzeResponse(result) };
  } catch (err) {
    console.error('❌ OCR処理に失敗:', err);
    return { status: 500, body: { success: false, error: 'analyze_failed', message: 'レシートの読み取りに失敗しました。時間をおいてもう一度お試しください。' } };
  }
};

// 保存する明細（画面の JSON 文字列、または API のオブジェクト）を検証する
const parseReceiptSubmission = (raw, allowedCategories) => {
  let data = raw;
  if (typeof raw === 'string') {
    try { data = JSON.parse(raw); } catch (e) { data = null; }
  }
  if (!data || !Array.isArray(data.items)) return { error: '明細がありません' };
  if (data.items.length > MAX_RECEIPT_ITEMS) return { error: `明細は${MAX_RECEIPT_ITEMS}件までです` };
  const toInt = (v) => Math.round(Number(String(v ?? '').replace(/,/g, '')));
  const items = [];
  for (const row of data.items) {
    const name = String(row?.name || '').trim().slice(0, 100);
    const category = String(row?.category || '').trim();
    const price = toInt(row?.price);
    if (!name && !price) continue;
    if (!name) return { error: '商品名が空の明細があります' };
    if (!Number.isFinite(price)) return { error: `「${name}」の金額が数値ではありません` };
    if (!allowedCategories.has(category)) return { error: `「${name}」の予算項目を選んでください` };
    const quantity = Number(row?.quantity);
    const unitPrice = toInt(row?.unitPrice ?? row?.unit_price);
    const discount = Math.abs(toInt(row?.discount)) || 0;
    items.push({
      name,
      category,
      price,
      quantity: Number.isFinite(quantity) && quantity > 0 ? quantity : 1,
      unit_price: Number.isFinite(unitPrice) ? unitPrice : price,
      discount
    });
  }
  if (items.length === 0) return { error: '明細がありません' };
  const externalTax = Math.max(0, toInt(data.externalTax) || 0);
  return { items, externalTax };
};

// 保存前の共通の検証：支払日・支払種別・明細・合計の検算。
// extraCategories は、編集時にそのレシートで使っていた予算項目（予算から外れた後でも残せるように）
const validateReceiptInput = async ({ groupId, date, paymentType, amount, receipt, extraCategories = [] }) => {
  const fail = (status, error, message, extra = {}) => ({ ok: false, status, error, message, ...extra });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) || Number.isNaN(new Date(date).getTime())) {
    return fail(400, 'invalid_date', '支払日を入力してください');
  }
  const payment = String(paymentType || '').trim();
  if (!payment || payment === 'Please Choice') {
    return fail(400, 'missing_payment_type', '支払種別を選択してください');
  }

  // 支払日の年度と今年度の、どちらの予算項目でも受け付ける（年度をまたいだ入力のため）
  const fiscalStartMonth = await getGroupFiscalStartMonth(groupId);
  const jsDate = new Date(date);
  const [dateYearCategories, currentYearCategories] = await Promise.all([
    loadReceiptCategories(groupId, fiscalYearOf(jsDate, fiscalStartMonth)),
    loadReceiptCategories(groupId, fiscalYearOf(new Date(), fiscalStartMonth))
  ]);
  const allowed = new Set([...dateYearCategories, ...currentYearCategories].map(c => c.name));
  extraCategories.filter(name => name && name !== RECEIPT_TAX_CATEGORY).forEach(name => allowed.add(name));
  const submission = parseReceiptSubmission(receipt, allowed);
  if (submission.error) {
    return fail(400, 'invalid_items', `保存できません。${submission.error}`);
  }

  // 合計の検算：明細（値引き後）＋外税 ＝ レシート合計
  const totalAmount = Math.round(Number(amount));
  const itemTotal = submission.items.reduce((sum, item) => sum + item.price, 0);
  const computedTotal = itemTotal + submission.externalTax;
  if (!Number.isFinite(totalAmount) || totalAmount <= 0 || totalAmount !== computedTotal) {
    return fail(422, 'receipt_total_mismatch',
      `保存できません。合計金額(${Number.isFinite(totalAmount) ? totalAmount : 0}円)と明細合計＋外税(${computedTotal}円)が一致していません。`,
      { totalAmount: Number.isFinite(totalAmount) ? totalAmount : null, computedTotal, difference: Number.isFinite(totalAmount) ? totalAmount - computedTotal : null });
  }
  return { ok: true, submission, totalAmount, payment, jsDate };
};

// 予算項目ごとに明細をまとめる（外税は「外税」項目で別に 1 件）。Map<予算項目, tags>
const groupItemsByCategory = (submission) => {
  const grouped = new Map();
  submission.items.forEach((item) => {
    if (!grouped.has(item.category)) grouped.set(item.category, []);
    grouped.get(item.category).push(item);
  });
  if (submission.externalTax > 0) {
    grouped.set(RECEIPT_TAX_CATEGORY, [
      ...(grouped.get(RECEIPT_TAX_CATEGORY) || []),
      { name: RECEIPT_TAX_CATEGORY, category: RECEIPT_TAX_CATEGORY, price: submission.externalTax, quantity: 1, unit_price: submission.externalTax, discount: 0 }
    ]);
  }
  return grouped;
};

// 明細を保存する。成功は { ok: true, docs }、失敗は { ok: false, status, error, message, ... }
const saveReceipt = async ({ groupId, userId, date, storeName, paymentType, amount, memo, receipt }) => {
  const checked = await validateReceiptInput({ groupId, date, paymentType, amount, receipt });
  if (!checked.ok) return checked;
  const { submission, totalAmount, payment, jsDate } = checked;

  // 予算項目ごとに 1 件の家計簿明細にまとめ、商品はタグとして持たせる
  const grouped = groupItemsByCategory(submission);

  const now = new Date();
  const userObjectId = new mongoose.Types.ObjectId(String(userId));
  const content = String(storeName || '').trim();
  const memoText = String(memo || '');
  const receiptDoc = await Receipt.create({
    group: groupId,
    user: userObjectId,
    date,
    storeName: content,
    total: totalAmount,
    externalTax: submission.externalTax,
    payment_type: payment,
    memo: memoText,
    entry_date: now
  });
  const docs = [...grouped.entries()].map(([category, tags]) => ({
    date,
    cf: '支出',
    content,
    expense_item: category,
    amount: tags.reduce((sum, tag) => sum + tag.price, 0),
    payment_type: payment,
    month: jsDate.getMonth() + 1,
    day: jsDate.getDate(),
    user: userObjectId,
    group: groupId,
    receipt: receiptDoc._id,
    tags,
    entry_date: now,
    memo: memoText
  }));

  let created;
  try {
    created = await Finance.insertMany(docs);
  } catch (err) {
    await Finance.deleteMany({ receipt: receiptDoc._id }).catch(() => {});
    await Receipt.deleteOne({ _id: receiptDoc._id }).catch(() => {});
    throw err;
  }
  return { ok: true, receipt: receiptDoc, docs: created };
};

// 編集画面に出すレシートの内容：レシート本体（なければ明細から復元）と、明細（予算項目ごとの Finance の tags をすべて並べたもの）。
// 外税は明細に入れず externalTax にする。tags の合計と家計簿明細の金額が合わない分（個別に金額を直した場合など）は「調整」の明細にする
const buildReceiptEditView = (receiptDoc, finances = []) => {
  const first = finances[0] || {};
  const items = [];
  let taxFromEntries = 0;
  finances.forEach((finance) => {
    const category = finance.cf === '支出' ? String(finance.expense_item || '') : '';
    const tags = Array.isArray(finance.tags) ? finance.tags : [];
    const amount = Number(finance.amount) || 0;
    if (category === RECEIPT_TAX_CATEGORY) {
      taxFromEntries += amount;
      return;
    }
    let tagTotal = 0;
    tags.forEach((tag) => {
      const price = Math.round(Number(tag?.price) || 0);
      tagTotal += price;
      const quantity = Number(tag?.quantity);
      const unitPrice = Number(tag?.unit_price);
      items.push({
        name: String(tag?.name || ''),
        category,
        quantity: Number.isFinite(quantity) && quantity > 0 ? quantity : 1,
        unitPrice: Number.isFinite(unitPrice) ? unitPrice : price,
        discount: Math.abs(Number(tag?.discount) || 0),
        price
      });
    });
    const rest = amount - tagTotal;
    if (rest !== 0) {
      items.push({
        name: tags.length ? `${category || '明細'}の調整` : (String(finance.content || '').trim() || category || '明細'),
        category,
        quantity: 1,
        unitPrice: rest,
        discount: 0,
        price: rest
      });
    }
  });
  // 予算の集計に使うのは家計簿明細なので、合計・外税・日付などは家計簿明細を優先し、なければレシート本体の値を使う
  const externalTax = Math.max(0, taxFromEntries);
  const dateValue = first.date || receiptDoc?.date;
  const pick = (financeValue, receiptValue) => (financeValue !== undefined && financeValue !== null ? financeValue : (receiptValue ?? ''));
  return {
    date: dateValue ? new Date(dateValue).toISOString().slice(0, 10) : '',
    storeName: String(pick(first.content, receiptDoc?.storeName)),
    paymentType: String(first.payment_type || receiptDoc?.payment_type || ''),
    memo: String(pick(first.memo, receiptDoc?.memo)),
    total: finances.reduce((sum, f) => sum + (Number(f.amount) || 0), 0),
    externalTax,
    taxMode: externalTax > 0 ? 'external' : 'internal',
    items,
    categories: [...new Set(finances.map(f => (f.cf === '支出' ? f.expense_item : '')).filter(c => c && c !== RECEIPT_TAX_CATEGORY))]
  };
};

// 編集画面で選べる予算項目：支払日の年度と今年度の予算項目に、このレシートで使っている項目（予算から外れたものも）を加える
const loadReceiptEditCategories = async (groupId, date, usedCategories = []) => {
  const fiscalStartMonth = await getGroupFiscalStartMonth(groupId);
  const jsDate = date && !Number.isNaN(new Date(date).getTime()) ? new Date(date) : new Date();
  const [dateYear, currentYear] = await Promise.all([
    loadReceiptCategoryList(groupId, fiscalYearOf(jsDate, fiscalStartMonth)),
    loadReceiptCategoryList(groupId, fiscalYearOf(new Date(), fiscalStartMonth))
  ]);
  const categories = [];
  const seen = new Set();
  [...dateYear.categories, ...currentYear.categories, ...usedCategories.map(name => ({ name, group: '', description: '' }))].forEach((c) => {
    if (!c.name || c.name === RECEIPT_TAX_CATEGORY || seen.has(c.name)) return;
    seen.add(c.name);
    categories.push(c);
  });
  return { useCategories: dateYear.useCategories || currentYear.useCategories, categories };
};

// レシートを編集して保存する。明細を予算項目ごとにまとめ直し、
// 同じ予算項目の家計簿明細は ID を保ったまま更新、新しい予算項目は追加、使わなくなった予算項目の明細は削除する
const updateReceipt = async ({ receiptId, groupId, date, storeName, paymentType, amount, memo, receipt }) => {
  const fail = (status, error, message) => ({ ok: false, status, error, message });
  if (!mongoose.Types.ObjectId.isValid(String(receiptId || ''))) return fail(404, 'not_found', 'レシートが見つかりません');
  const existing = await Finance.find({ receipt: receiptId, group: groupId }).sort({ _id: 1 });
  if (existing.length === 0) return fail(404, 'not_found', 'レシートが見つかりません');

  const checked = await validateReceiptInput({
    groupId, date, paymentType, amount, receipt,
    extraCategories: existing.filter(f => f.cf === '支出').map(f => f.expense_item)
  });
  if (!checked.ok) return checked;
  const { submission, totalAmount, payment, jsDate } = checked;
  const grouped = groupItemsByCategory(submission);

  const content = String(storeName || '').trim();
  const memoText = String(memo || '');
  const owner = existing[0].user;
  const receiptDoc = await Receipt.findOne({ _id: receiptId, group: groupId });
  const reusable = new Map();
  existing.forEach((finance) => {
    const key = finance.cf === '支出' ? String(finance.expense_item || '') : '';
    if (key && !reusable.has(key)) reusable.set(key, finance);
  });
  const now = new Date();
  const common = {
    date,
    cf: '支出',
    content,
    payment_type: payment,
    month: jsDate.getMonth() + 1,
    day: jsDate.getDate(),
    memo: memoText,
    income_item: undefined,
    dedu_item: undefined,
    saving_item: undefined
  };
  const keptIds = new Set();
  const toInsert = [];
  const updates = [];
  grouped.forEach((tags, category) => {
    const fields = { ...common, expense_item: category, amount: tags.reduce((sum, tag) => sum + tag.price, 0), tags };
    const target = reusable.get(category);
    if (target) {
      keptIds.add(String(target._id));
      updates.push({ target, fields });
    } else {
      toInsert.push({ ...fields, user: owner, group: groupId, receipt: receiptId, entry_date: existing[0].entry_date || now });
    }
  });
  const removeIds = existing.filter(f => !keptIds.has(String(f._id))).map(f => f._id);

  // 追加を先に行い、失敗したら何も変えない
  const inserted = toInsert.length ? await Finance.insertMany(toInsert) : [];
  try {
    for (const { target, fields } of updates) {
      target.set(fields);
      target.update_date = now;
      await target.save();
    }
  } catch (err) {
    if (inserted.length) await Finance.deleteMany({ _id: { $in: inserted.map(d => d._id) } }).catch(() => {});
    throw err;
  }
  if (removeIds.length) await Finance.deleteMany({ _id: { $in: removeIds } });

  const receiptFields = { date, storeName: content, total: totalAmount, externalTax: submission.externalTax, payment_type: payment, memo: memoText };
  if (receiptDoc) {
    await Receipt.updateOne({ _id: receiptDoc._id }, { $set: receiptFields });
  } else {
    // 古いデータでレシート本体がない場合は作る（明細の receipt と同じ ID）
    await Receipt.create({ _id: receiptId, group: groupId, user: owner, entry_date: existing[0].entry_date || now, ...receiptFields });
  }
  return { ok: true, count: grouped.size, updated: updates.length, inserted: inserted.length, removed: removeIds.length };
};

module.exports = {
  RECEIPT_TAX_CATEGORY,
  getGroupFiscalStartMonth,
  loadReceiptCategoryList,
  loadReceiptCategories,
  loadReceiptHistory,
  analyzeReceiptFile,
  parseReceiptSubmission,
  validateReceiptInput,
  groupItemsByCategory,
  buildReceiptEditView,
  loadReceiptEditCategories,
  saveReceipt,
  updateReceipt
};
