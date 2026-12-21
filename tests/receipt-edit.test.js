// レシートの編集（Utils/receipt/service.js の buildReceiptEditView・updateReceipt、views/receipt/edit.ejs、一覧のメニュー）のテスト。
// データベースは使わず、モデルの関数を差し替えて確かめる。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ejs = require('ejs');
const cheerio = require('cheerio');
const mongoose = require('mongoose');

// 予算項目の読み込みと年度の設定を差し替えてから service を読み込む
const budgetMasterStore = require('../Utils/budgetMasterStore');
budgetMasterStore.loadBudgetMaster = async () => ({
  use_categories: false,
  items: [{ item: '副食物費' }, { item: '日用品' }, { item: '外税' }]
});
const Group = require('../models/groups');
Group.findById = () => ({ select: () => ({ lean: async () => ({ financeFiscalStartMonth: 1 }) }) });
const Finance = require('../models/finance');
const Receipt = require('../models/receipt');
const { buildReceiptEditView, updateReceipt } = require('../Utils/receipt/service');

const id = () => new mongoose.Types.ObjectId();

test('buildReceiptEditView: 予算項目ごとの明細の商品を 1 つの一覧にし、外税は別に持つ', () => {
  const view = buildReceiptEditView({ externalTax: 30, storeName: '古い店名' }, [
    { cf: '支出', expense_item: '副食物費', amount: 300, date: new Date('2026-12-20'), content: 'スーパー', payment_type: '現金', memo: '',
      tags: [{ name: 'にんじん', price: 100, quantity: 2, unit_price: 50, discount: 0 }, { name: '牛乳', price: 200 }] },
    { cf: '支出', expense_item: '日用品', amount: 98, tags: [{ name: '洗剤', price: 98, quantity: 1, unit_price: 148, discount: 50 }] },
    { cf: '支出', expense_item: '外税', amount: 31, tags: [{ name: '外税', price: 31 }] }
  ]);
  assert.equal(view.date, '2026-12-20');
  assert.equal(view.storeName, 'スーパー', '家計簿明細の値を優先する');
  assert.equal(view.paymentType, '現金');
  assert.equal(view.total, 429);
  assert.equal(view.externalTax, 31, '外税は家計簿明細の「外税」の金額');
  assert.equal(view.taxMode, 'external');
  assert.deepEqual(view.items.map(i => [i.name, i.category, i.quantity, i.unitPrice, i.discount, i.price]), [
    ['にんじん', '副食物費', 2, 50, 0, 100],
    ['牛乳', '副食物費', 1, 200, 0, 200],
    ['洗剤', '日用品', 1, 148, 50, 98]
  ]);
  assert.deepEqual(view.categories, ['副食物費', '日用品']);
});

test('buildReceiptEditView: 個別に金額を直した分は「調整」の明細にして合計を合わせる', () => {
  const view = buildReceiptEditView(null, [
    { cf: '支出', expense_item: '副食物費', amount: 250, date: new Date('2026-12-20'), tags: [{ name: 'パン', price: 200 }] },
    { cf: '支出', expense_item: '日用品', amount: 120, content: 'スーパー', tags: [] }
  ]);
  assert.equal(view.taxMode, 'internal');
  assert.deepEqual(view.items.map(i => [i.name, i.category, i.price]), [
    ['パン', '副食物費', 200], ['副食物費の調整', '副食物費', 50], ['スーパー', '日用品', 120]
  ]);
  assert.equal(view.items.reduce((s, i) => s + i.price, 0) + view.externalTax, view.total);
});

const stubModels = (existing, receiptDoc) => {
  const calls = { inserted: [], deleted: [], saved: [], receiptUpdate: null, receiptCreate: null };
  const docs = existing.map(fields => {
    const doc = new Finance(fields);
    doc.save = async function () { calls.saved.push(this.toObject()); return this; };
    return doc;
  });
  Finance.find = () => ({ sort: async () => docs });
  Finance.insertMany = async (rows) => { calls.inserted.push(...rows); return rows.map(r => ({ ...r, _id: id() })); };
  Finance.deleteMany = async (query) => { calls.deleted.push(query); };
  Receipt.findOne = async () => receiptDoc;
  Receipt.updateOne = async (query, update) => { calls.receiptUpdate = update; };
  Receipt.create = async (fields) => { calls.receiptCreate = fields; };
  return { calls, docs };
};

test('updateReceipt: 同じ予算項目は ID を保って更新し、新しい項目は追加、使わなくなった項目は削除する', async () => {
  const groupId = id();
  const receiptId = id();
  const owner = id();
  const keepId = id();
  const removeId = id();
  const { calls } = stubModels([
    { _id: keepId, cf: '支出', expense_item: '副食物費', amount: 300, date: new Date('2026-12-20'), month: 12, day: 20, payment_type: '現金', user: owner, group: groupId, receipt: receiptId, tags: [{ name: 'にんじん', price: 300 }] },
    { _id: removeId, cf: '支出', expense_item: '外税', amount: 24, date: new Date('2026-12-20'), month: 12, day: 20, payment_type: '現金', user: owner, group: groupId, receipt: receiptId, tags: [{ name: '外税', price: 24 }] }
  ], { _id: receiptId });

  const result = await updateReceipt({
    receiptId, groupId, date: '2026-12-21', storeName: ' 八百屋 ', paymentType: 'カード', amount: 548, memo: 'まとめ買い',
    receipt: { items: [
      { name: 'にんじん', category: '副食物費', quantity: 2, unitPrice: 150, price: 300 },
      { name: '洗剤', category: '日用品', quantity: 1, unitPrice: 298, discount: 50, price: 248 }
    ], externalTax: 0 }
  });
  assert.equal(result.ok, true);
  assert.deepEqual([result.count, result.updated, result.inserted, result.removed], [2, 1, 1, 1]);
  assert.equal(calls.saved.length, 1);
  assert.equal(String(calls.saved[0]._id), String(keepId));
  assert.equal(calls.saved[0].content, '八百屋');
  assert.equal(calls.saved[0].payment_type, 'カード');
  assert.equal(calls.saved[0].day, 21);
  assert.deepEqual(calls.saved[0].tags.map(t => [t.name, t.quantity, t.unit_price, t.price]), [['にんじん', 2, 150, 300]]);
  assert.equal(calls.inserted.length, 1);
  assert.equal(calls.inserted[0].expense_item, '日用品');
  assert.equal(calls.inserted[0].amount, 248);
  assert.equal(String(calls.inserted[0].user), String(owner), '追加する明細はレシートの使用者のもの');
  assert.equal(String(calls.inserted[0].receipt), String(receiptId));
  assert.deepEqual(calls.deleted[0]._id.$in.map(String), [String(removeId)]);
  assert.equal(calls.receiptUpdate.$set.total, 548);
  assert.equal(calls.receiptUpdate.$set.externalTax, 0);
  assert.equal(calls.receiptUpdate.$set.memo, 'まとめ買い');
});

test('updateReceipt: 合計が合わない・予算項目がないときは何も変えない', async () => {
  const groupId = id();
  const receiptId = id();
  const { calls } = stubModels([
    { cf: '支出', expense_item: '旧項目', amount: 100, date: new Date('2026-12-20'), month: 12, day: 20, payment_type: '現金', user: id(), group: groupId, receipt: receiptId, tags: [{ name: 'パン', price: 100 }] }
  ], null);
  const mismatch = await updateReceipt({ receiptId, groupId, date: '2026-12-20', storeName: '店', paymentType: '現金', amount: 150,
    receipt: { items: [{ name: 'パン', category: '旧項目', price: 100 }] } });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error, 'receipt_total_mismatch');
  const unknown = await updateReceipt({ receiptId, groupId, date: '2026-12-20', storeName: '店', paymentType: '現金', amount: 100,
    receipt: { items: [{ name: 'パン', category: '果物', price: 100 }] } });
  assert.match(unknown.message, /予算項目を選んで/);
  assert.deepEqual([calls.inserted.length, calls.saved.length, calls.deleted.length], [0, 0, 0]);

  // 予算から外れた項目（このレシートで使っていたもの）はそのまま使える。レシート本体がなければ作る
  const kept = await updateReceipt({ receiptId, groupId, date: '2026-12-20', storeName: '店', paymentType: '現金', amount: 100,
    receipt: { items: [{ name: 'パン', category: '旧項目', price: 100 }] } });
  assert.equal(kept.ok, true);
  assert.equal(String(calls.receiptCreate._id), String(receiptId));
});

test('views/receipt/edit.ejs: 明細と予算項目を画面に渡す', async () => {
  const html = await ejs.renderFile(path.join(__dirname, '../views/receipt/edit.ejs'), {
    layout: () => {},
    embedded: true,
    receiptId: 'r1',
    receiptView: { date: '2026-12-20', storeName: 'スーパー', paymentType: '現金', memo: '', total: 300, externalTax: 0, taxMode: 'internal',
      items: [{ name: '</script>', category: '副食物費', quantity: 1, unitPrice: 300, discount: 0, price: 300 }] },
    receiptCategories: [{ name: '副食物費', group: '', description: '' }],
    payments: ['現金', 'カード'],
    ownerName: '太郎',
    returnTo: '/finance/list'
  });
  const $ = cheerio.load(html);
  assert.equal($('#payment_type option:selected').val(), '現金');
  assert.equal($('#amount').val(), '300');
  assert.equal($('#taxModeInternal').attr('checked'), 'checked');
  assert.ok(!html.includes('"</script>"'), 'スクリプト内の < はエスケープする');
  assert.match(html, /\/js\/receiptReader\.js/);
});

test('一覧：レシートの行はレシートの編集画面を開く', async () => {
  const html = await ejs.renderFile(path.join(__dirname, '../views/partials/financeNoticeList.ejs'), {
    currentUser: { _id: 'u1' },
    finances: [
      { _id: 'a', cf: '支出', amount: 400, user: 'u1', isReceiptGroup: true, receiptId: 'r1', receiptEntries: [{ id: 'a', category: '副食物費', amount: 300, user: 'u1' }, { id: 'b', category: '日用品', amount: 100, user: 'u1' }] },
      { _id: 'c', cf: '支出', expense_item: '交通費', amount: 200, user: 'u1' }
    ]
  });
  const $ = cheerio.load(html);
  assert.equal($('li').eq(0).attr('data-finance-edit-url'), '/finance/receipt/r1/edit');
  assert.equal($('li').eq(0).attr('data-finance-receipt-delete-url'), '/finance/receipt/r1');
  assert.equal($('li').eq(1).attr('data-finance-edit-url'), '/finance/c/edit');
});
