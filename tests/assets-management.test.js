const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ejs = require('ejs');
const cheerio = require('cheerio');
const mongoose = require('mongoose');
const root = path.resolve(__dirname, '..');
const assetId = '507f1f77bcf86cd799439011';
const inventoryId = '507f1f77bcf86cd799439012';

function query(value) {
  const promise = Promise.resolve(value);
  promise.sort = promise.populate = promise.select = () => promise;
  return promise;
}
// 株価ページ（日経）の最小HTML。price を返す。
const stockHtml = price => `<dl><dd class="m-stockPriceElm_value now">${price.toLocaleString()}円</dd></dl>`;
function setup({ stockPrice } = {}) {
  const routes = [];
  const state = { assets: [], inventories: [], saved: [], queries: [] };
  class Asset {
    constructor(data) { Object.assign(this, data); }
    async save() { state.saved.push(this); }
    static find(filter) { state.queries.push(['assets', filter]); return query(state.assets); }
    static findOne(filter) { state.queries.push(['asset', filter]); return query(state.assets[0] || null); }
    static async findOneAndUpdate(filter, update) { state.queries.push(['update', filter, update]); return state.assets[0] || null; }
    static async bulkWrite(operations) { state.queries.push(['bulk', operations]); }
    static async deleteOne(filter) { state.queries.push(['delete', filter]); return { deletedCount: 1 }; }
  }
  const Inventory = {
    find: filter => { state.queries.push(['inventories', filter]); return query(state.inventories); },
    findOne: filter => { state.queries.push(['inventory', filter]); return query(state.inventories[0] || null); },
    create: async data => { const inventory = { ...data, _id: inventoryId }; state.saved.push(inventory); return inventory; }
  };
  const router = Object.fromEntries(['get', 'post', 'delete'].map(method => [method, (...args) => routes.push({ method, args })]));
  const scopedRequire = name => {
    if (name === 'express') return { Router: () => router };
    if (name === 'mongoose') return mongoose;
    if (name === '../models/assets') return Asset;
    if (name === '../models/groups') return { findById: () => query({ members: [{ _id: assetId, displayname: 'メンバー' }] }), exists: async filter => filter.$or[0].members === assetId };
    if (name === '../models/assetInventory') return Inventory;
    if (name === '../middleware') return { ensureAuthenticated: () => {}, logAction: async () => {} };
    if (name === 'axios') return stockPrice == null ? {} : { get: async () => ({ data: stockHtml(stockPrice) }) };
    if (name === 'cheerio') return cheerio;
    if (['../models/users', 'passport'].includes(name)) return {};
    if (name === 'crypto') return require('node:crypto');
    if (name === '../Utils/assetWorkbook') return require('../Utils/assetWorkbook');
    throw Error(`Unexpected dependency: ${name}`);
  };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'routes/asset.js'), 'utf8'), { require: scopedRequire, module: { exports: {} }, console });
  const route = (method, url) => routes.find(entry => entry.method === method && entry.args[0] === url).args;
  return { state, route };
}
function response() {
  return { statusCode: 200, status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }, send(body) { this.body = body; return this; },
    redirect(url) { this.redirectTo = url; }, render(view, locals) { this.view = view; this.locals = locals; } };
}
function request(body = {}) {
  return { body, params: { id: assetId }, query: {}, session: { activeGroupId: 'group-a' }, user: { _id: 'user-a' }, flash() {}, get: () => 'application/json' };
}
const assetData = { _id: assetId, asset_cf: '金融資産', asset_item: '預貯金', content: '普通預金', amount: 200000, monetary_unit: '円', entry_date: new Date('2026-01-01'), update_date: new Date('2026-11-01') };
const currentAsset = extra => { const data = { ...assetData, ...extra }; return { ...data, toObject: () => ({ ...data }) }; };

test('overview uses the latest inventory amounts and sums the displayed assets', async () => {
  const { state, route } = setup();
  state.assets = [currentAsset(), currentAsset({ _id: inventoryId, asset_cf: '負債', asset_item: '住宅ローン', amount: -50000 })];
  state.inventories = [
    { inventoryMonth: new Date('2026-06-01'), totalByCf: { 金融資産: 100000 }, items: [{ asset: assetId, amount: 100000, amountYen: 100000 }] },
    { inventoryMonth: new Date('2026-09-01'), totalByCf: { 金融資産: 350000, 負債: -30000 }, items: [
      { asset: new mongoose.Types.ObjectId(assetId), amount: 350000, amountYen: 350000, updatedAt: new Date('2026-10-01') },
      { asset: inventoryId, amount: -30000, amountYen: -30000 }
    ] }
  ];
  const res = response(); await route('get', '/display').at(-1)(request(), res);
  assert.equal(res.view, 'assets/display'); assert.equal(res.locals.totalYen, 320000);
  assert.equal(res.locals.assets[0].amount, 350000); assert.equal(res.locals.assets[0].amountYen, 350000);
  assert.equal(res.locals.assets[0].update_date.getTime(), new Date('2026-10-01').getTime());
  assert.equal(res.locals.assets[1].amountYen, -30000);
  assert.equal(res.locals.totalByCf['金融資産'], 350000); assert.equal(res.locals.totalByCf['負債'], -30000);
  assert.equal(res.locals.chartData.series.financial[0], 100000);
  assert.equal(state.queries[0][1].group, 'group-a');
  assert.equal(state.queries[1][1].group, 'group-a');
  assert.equal(state.assets[0].amount, 200000);
});

test('overview sorts assets by asset name in Japanese order regardless of registrant', async () => {
  const { state, route } = setup();
  const userA = { _id: 'user-a', displayname: 'あおい' };
  const userB = { _id: 'user-b', username: 'はる' };
  state.assets = [
    currentAsset({ _id: '3', user: userA, content: '預金' }),
    currentAsset({ _id: '2', user: userA, content: '口座10' }),
    currentAsset({ _id: '1', user: userB, content: '口座2' })
  ];
  const res = response(); await route('get', '/display').at(-1)(request(), res);
  assert.deepEqual(Array.from(res.locals.assets, asset => asset._id), ['1', '2', '3']);
  assert.equal(res.locals.totalYen, 600000);
});

test('overview falls back to registered amounts for assets without inventory', async () => {
  for (const inventories of [[], [{ inventoryMonth: new Date('2026-09-01'), items: [], totalByCf: {} }]]) {
    const { state, route } = setup(); state.assets = [currentAsset()]; state.inventories = inventories;
    const res = response(); await route('get', '/display').at(-1)(request(), res);
    assert.equal(res.locals.assets[0].amount, 200000);
    assert.equal(res.locals.assets[0].amountYen, 200000); assert.equal(res.locals.totalYen, 200000);
  }
});

test('overview values stock quantities from the latest inventory at the current price', async () => {
  const { state, route } = setup({ stockPrice: 3500 });
  state.assets = [currentAsset({ asset_item: '株式', monetary_unit: '数量', code: '1234', amount: 10 }), currentAsset({ _id: inventoryId })];
  state.inventories = [{ inventoryMonth: new Date('2026-09-01'), totalByCf: {}, items: [
    { asset: assetId, amount: 20, amountYen: 60000 },
    { asset: inventoryId, amount: 0, amountYen: 0 }
  ] }];
  const res = response(); await route('get', '/display').at(-1)(request(), res);
  assert.equal(res.locals.assets[0].amount, 20); assert.equal(res.locals.assets[0].amountYen, 70000);
  assert.equal(res.locals.assets[0].isCurrentValuation, true);
  assert.equal(res.locals.assets[1].amount, 0); assert.equal(res.locals.assets[1].amountYen, 0);
  assert.equal(res.locals.totalYen, 70000); assert.equal(res.locals.showRateInfo, true);
  assert.equal(res.locals.stockPrices['1234'], 3500);
  assert.equal(state.inventories[0].items[0].amountYen, 60000);
});

test('inventory save stores the valuation price and date for stock quantities', async () => {
  const { state, route } = setup({ stockPrice: 3500 });
  state.assets = [currentAsset({ asset_item: '株式', monetary_unit: '数量', code: '1234', amount: 10 })];
  const now = new Date(); const month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const req = request({ inventoryMonth: month, items: [{ asset: assetId, amount: '30', amountYen: '0' }] });
  const res = response(); await route('post', '/inventory').at(-1)(req, res);
  const item = state.saved[0].items[0];
  assert.equal(item.amount, 30); assert.equal(item.unitPrice, 3500); assert.equal(item.amountYen, 105000);
  assert(Number.isFinite(item.valuedAt?.getTime())); assert.equal(state.saved[0].totalYen, 105000);
});

test('invalid asset data and missing group are rejected before mutation', () => {
  const { state, route } = setup(); const validate = route('post', '/create')[2];
  for (const body of [{ ...assetData, amount: '' }, { ...assetData, amount: 'Infinity' }, { ...assetData, asset_item: 'Please Choice' }, { ...assetData, monetary_unit: 'Please Choice' }]) {
    const res = response(); let passed = false; validate(request(body), res, () => { passed = true; });
    assert.equal(passed, false); assert.equal(res.statusCode, 400);
  }
  const req = request(assetData); req.session = {}; const res = response();
  validate(req, res, () => assert.fail('No group should be rejected')); assert.equal(res.statusCode, 403);
  assert.equal(state.saved.length, 0);
});

test('create, update and delete are scoped to the active group; untouched notes are omitted', async () => {
  const { state, route } = setup(); state.assets = [currentAsset()];
  const req = request(assetData); const created = response(); await route('post', '/create').at(-1)(req, created);
  assert.equal(created.body.ok, true); assert.equal(state.saved[0].group, 'group-a'); assert.equal(state.saved[0].createdBy, 'user-a');
  const updated = response(); await route('post', '/update/:id').at(-1)(req, updated);
  assert.equal(updated.body.ok, true);
  const mutation = state.queries.find(item => item[0] === 'update');
  assert.equal(mutation[1].group, 'group-a'); assert.equal(mutation[1]._id, assetId);
  assert.equal(Object.hasOwn(mutation[2], 'secure_note'), false);
  assert(Number.isFinite(new Date(mutation[2].amountEditedAt).getTime()));
  const deleted = response(); await route('delete', '/:id').at(-1)(req, deleted);
  assert.equal(state.queries.find(item => item[0] === 'delete')[1].group, 'group-a');
  assert.equal(deleted.redirectTo, '/asset/display#assetList');
});

test('snapshot detail preserves deleted assets and queries only the active group', async () => {
  const { state, route } = setup();
  state.inventories = [{ inventoryMonth: new Date('2026-09-01'), items: [{ content: '削除済みの資産', amountYen: 1234 }] }];
  const res = response(); await route('get', '/history/:id').at(-1)(request(), res);
  assert.equal(res.view, 'assets/historyDetail'); assert.equal(res.locals.inventory.items[0].content, '削除済みの資産');
  assert.equal(state.queries[0][1].group, 'group-a');
  state.inventories = []; const absent = response(); await route('get', '/history/:id').at(-1)(request(), absent); assert.equal(absent.statusCode, 404);
});

test('snapshot detail sorts saved asset names without changing the snapshot order', async () => {
  const { state, route } = setup();
  const items = [
    { content: '預金', updatedBy: { displayname: 'あおい' } },
    { content: '口座10' },
    { content: '口座2', updatedBy: { displayname: 'はる' } }
  ];
  state.inventories = [{ inventoryMonth: new Date('2026-09-01'), items }];
  const res = response();
  await route('get', '/history/:id').at(-1)(request(), res);
  assert.deepEqual(Array.from(res.locals.items, item => item.content), ['口座2', '口座10', '預金']);
  assert.deepEqual(items.map(item => item.content), ['預金', '口座10', '口座2']);
});

test('snapshot detail uses the overview name and tags while preserving valuation columns', () => {
  const updatedAt = new Date('2026-11-01T00:00:00Z');
  const items = [{ content: '<普通預金>', asset_cf: '金融資産', asset_item: '預貯金', code: '1234', amount: 2,
    amountYen: 3000, unitPrice: 1500, updatedAt, updatedBy: { displayname: 'あおい' } }];
  const html = ejs.render(fs.readFileSync(path.join(root, 'views/assets/historyDetail.ejs'), 'utf8'), {
    layout() {}, monthValue: '2026-09', inventory: { items, updatedAt, totalYen: 3000 }, items
  }, { filename: path.join(root, 'views/assets/historyDetail.ejs') });
  const $ = cheerio.load(html);
  assert.equal($('.notice-history-row').length, 1);
  assert.equal($('.notice-asset-name').text(), '<普通預金>');
  assert.equal($('.notice-asset-tags .notice-chip').length, 2);
  assert.match($('.finance-notice-amount').text(), /¥3,000[\s\S]*数量／金額 2[\s\S]*単価 ¥1,500/);
  assert.match($('.notice-asset-dates').text(), /2026\/11\/1.*あおい/);

});

test('unified overview renders modals, dates, tags and escaped row data', () => {
  const render = assets => ejs.render(fs.readFileSync(path.join(root, 'views/assets/display.ejs'), 'utf8'), {
    layout() {}, assets, groupMembers: [{ _id: assetId, displayname: 'メンバー' }], inventoryCallout: null, latestInventory: null, totalYen: 200000,
    totalByCf: { 金融資産: 200000, 実物資産: 0, 無形資産: 0, 負債: 0 }, chartData: { labels: [], series: {} }, showRateInfo: false,
    asset_cfs: ['Please Choice', '金融資産'], current_assets: ['預貯金'], fixed_assets: [], intangible_assets: [], monetary_units: ['円']
  }, { filename: path.join(root, 'views/assets/display.ejs') });
  const content = `普通預金 "'><script>alert(1)</script>`;
  const $ = cheerio.load(render([{ ...assetData, content, amountYen: 200000, secure_note: 'NEVER_RENDER_THIS_NOTE' }]));
  assert.equal($('a[href="/asset/export/excel"]').length, 1);
  assert.equal($('#newAssetBtn').length, 1); assert.equal($('#assetModal').length, 1); assert.equal($('#assetForm').length, 1);
  assert.equal($('.asset-management-row .asset-drag-handle').length, 1); assert.equal($('#assetRowMenu [role="menuitem"]').length, 2);
  assert.equal($('.asset-management-row .notice-chip').length, 3);
  assert.equal($('.notice-asset-creator').text(), '登録者: 不明');
  assert.equal($('.finance-notice-content').children().first().hasClass('notice-asset-name'), true);
  for (const [people, expected] of [
    [{ createdBy: { displayname: '<登録者>', username: 'creator' }, user: { displayname: '所有者' } }, '<登録者>'],
    [{ createdBy: { username: 'creator' } }, 'creator'],
    [{ user: { displayname: '旧データの登録者' } }, '旧データの登録者']
  ]) {
    const tagged = cheerio.load(render([{ ...assetData, ...people }]));
    assert.equal(tagged('.notice-asset-creator').text(), `登録者: ${expected}`);
    assert.equal(tagged('.notice-asset-creator').children().length, 0);
  }
  assert.equal(JSON.parse($('.asset-management-row').attr('data-asset')).content, content);
  assert.equal($('.asset-management-row script').length, 0); assert(!$.html().includes('NEVER_RENDER_THIS_NOTE'));
  assert($('.notice-asset-dates').text().includes('登録')); assert($('.notice-asset-dates').text().includes('更新'));
  assert.equal($('a[href="/asset/inventory"]').length, 1); assert.equal($('a[href="/asset/history"]').length, 1);
  const classified = cheerio.load(render(['定期預金', '預貯金', '株式'].map(asset_item => ({ ...assetData, asset_item }))));
  assert.equal(classified('#assetList .asset-subcategory-heading').length, 0);
  assert.deepEqual(classified('.asset-summary-financial-detail td:first-child').map((i, el) => classified(el).text()).get(), ['普通預金 小計', '定期預金 小計', '株式 小計']);
  const subtotals = cheerio.load(render([
    { ...assetData, asset_item: '預貯金', amountYen: 100 },
    { ...assetData, asset_item: '預貯金', amountYen: 250 },
    { ...assetData, asset_item: '定期預金', amountYen: 1000 },
    { ...assetData, asset_item: '株式', amountYen: 500 },
    { ...assetData, asset_item: '為替', amountYen: 150 },
    { ...assetData, asset_cf: '実物資産', amountYen: 9999 }
  ]));
  assert.deepEqual(subtotals('.asset-summary-financial-detail td.text-end').map((i, el) => subtotals(el).text()).get(), ['¥350', '¥1,000', '¥500', '¥150']);
  const empty = cheerio.load(render([])); assert.equal(empty('#newAssetBtn').length, 1); assert.equal(empty('.notice-empty').length, 1);
});


test('inventory save opens the saved snapshot detail and leaves current assets unchanged', async () => {
  const { state, route } = setup(); state.assets = [currentAsset()];
  const req = request({ inventoryMonth: '2020-09', items: [{ asset: assetId, amount: '250000', amountYen: '250000' }] });
  const res = response(); await route('post', '/inventory').at(-1)(req, res);
  assert.equal(res.redirectTo, `/asset/history/${inventoryId}`);
  assert.equal(state.saved[0].totalYen, 250000); assert.equal(state.saved[0].group, 'group-a');
  assert.equal(state.assets[0].amount, 200000);
});

function clientFixture() {
  const ids = {};
  const element = () => {
    const classes = new Set();
    return { events: {}, style: {}, dataset: {}, value: '', disabled: false, options: [{ value: 'Please Choice' }],
      classList: { add: value => classes.add(value), remove: value => classes.delete(value), contains: value => classes.has(value) },
      addEventListener(name, fn) { (this.events[name] ||= []).push(fn); },
      emit(name, event = {}) { return Promise.all((this.events[name] || []).map(fn => fn(event))); },
      setAttribute(name, value) { if (name === 'disabled') this.disabled = true; },
      removeAttribute(name) { if (name === 'disabled') this.disabled = false; },
      querySelectorAll() { return []; }, querySelector() { return submitButton; },
      focus() {}, contains() { return false; }, getBoundingClientRect() { return { left: 10, top: 20 }; }
    };
  };
  const submitButton = element();
  for (const id of ['assetCreatedBy', 'assetRegistrantGroup', 'asset_cf', 'current_asset_group', 'fixed_asset_group', 'intangible_asset_group', 'debt_group', 'assetModal', 'assetModalLabel', 'assetForm', 'newAssetBtn', 'unlockSecureNoteBtn', 'secureNoteAuthSection', 'verifySecureNoteBtn', 'secureNotePassword', 'secure_note', 'assetIdField', 'assetFormError', 'assetRowMenu', 'assetRowEdit', 'assetRowDelete', 'code', 'content', 'amount', 'monetary_unit', 'asset_item_current', 'asset_item_fixed', 'asset_item_intangible', 'asset_item_debt']) ids[id] = element();
  const groupInputs = ['asset_item_current', 'asset_item_fixed', 'asset_item_intangible', 'asset_item_debt'];
  ['current_asset_group', 'fixed_asset_group', 'intangible_asset_group', 'debt_group'].forEach((name, i) => { ids[name].querySelectorAll = () => [ids[groupInputs[i]]]; });
  ids.assetForm.reset = () => { for (const id of ['asset_cf', 'code', 'content', 'amount', 'monetary_unit', ...groupInputs]) ids[id].value = ''; };
  const row = element(); row.dataset = { id: assetId, asset: JSON.stringify({ ...assetData, id: assetId }) };
  const doc = element(); doc.getElementById = id => ids[id] || null;
  doc.querySelectorAll = selector => selector === '.asset-management-row' ? [row] : [];
  const win = element(); win.location = { search: '', href: '' }; win.innerWidth = 400; win.innerHeight = 600; win.confirm = () => false;
  let shown = 0, timer, requests = [], failure = false;
  const context = { document: doc, window: win, console, URLSearchParams,
    alert: message => { throw Error(message); },
    bootstrap: { Modal: function () { return { show() { shown++; } }; } },
    setTimeout: fn => { timer = fn; return 1; }, clearTimeout: () => { timer = null; },
    FormData: class { delete() {} *[Symbol.iterator]() { yield ['content', ids.content.value]; } },
    fetch: async (url, options) => { requests.push({ url, options }); return { ok: !failure, json: async () => failure ? { ok: false, message: '保存失敗' } : url.startsWith('/secure-note/') ? { secure_note: '認証後の機密情報' } : { ok: true } }; }
  };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'public/js/assetManagement.js'), 'utf8'), context);
  return { ids, row, doc, win, context, requests, shown: () => shown, timer: () => timer, fail: () => { failure = true; } };
}

test('right-click edits raw values; touch hold cancels while scrolling; delete asks for confirmation', async () => {
  const ui = clientFixture(); await ui.doc.emit('DOMContentLoaded');
  let prevented = false;
  await ui.row.emit('contextmenu', { preventDefault() { prevented = true; }, clientX: 380, clientY: 590 });
  assert(prevented); assert(ui.ids.assetRowMenu.classList.contains('show'));
  assert.equal(ui.ids.assetRowDelete.action, `/asset/${assetId}?_method=DELETE`);
  await ui.ids.assetRowEdit.emit('click'); assert.equal(ui.ids.content.value, '普通預金'); assert.equal(ui.ids.amount.value, 200000);
  assert.equal(ui.shown(), 1); assert.equal(ui.ids.secure_note.disabled, true);
  await ui.row.emit('pointerdown', { pointerType: 'touch', isPrimary: true, button: 0, clientX: 10, clientY: 10 });
  await ui.row.emit('pointermove', { clientX: 25, clientY: 10 }); assert.equal(ui.timer(), null);
  await ui.row.emit('pointerdown', { pointerType: 'mouse', isPrimary: true, button: 0 }); assert.equal(ui.timer(), null);
  await ui.row.emit('pointerdown', { pointerType: 'touch', isPrimary: true, button: 0, clientX: 10, clientY: 10 }); ui.timer()();
  assert(ui.ids.assetRowMenu.classList.contains('show'));
  let cancelled = false; await ui.ids.assetRowDelete.emit('submit', { preventDefault() { cancelled = true; } }); assert(cancelled);
});

test('modal authentication clears sensitive fields on close and retains edits after a save error', async () => {
  const ui = clientFixture(); await ui.doc.emit('DOMContentLoaded');
  await ui.row.emit('contextmenu', { preventDefault() {}, clientX: 10, clientY: 10 }); await ui.ids.assetRowEdit.emit('click');
  ui.ids.secureNotePassword.value = 'test-only-password'; await ui.ids.verifySecureNoteBtn.emit('click');
  assert.equal(ui.ids.secure_note.value, '認証後の機密情報'); assert.equal(ui.ids.secure_note.disabled, false);
  ui.ids.content.value = '変更した内容'; ui.fail(); await ui.ids.assetForm.emit('submit', { preventDefault() {} });
  assert.equal(ui.ids.assetFormError.textContent, '保存失敗'); assert.equal(ui.ids.content.value, '変更した内容'); assert.equal(ui.win.location.href, '');
  await ui.ids.assetModal.emit('hidden.bs.modal'); assert.equal(ui.ids.secure_note.value, ''); assert.equal(ui.ids.secure_note.disabled, true); assert.equal(ui.ids.secureNotePassword.value, '');
});


test('Excel workbook import matches the directory and filename case on disk', () => {
  const source = fs.readFileSync(path.join(root, 'routes/asset.js'), 'utf8');
  const importPath = source.match(/require\('([^']*\/assetWorkbook)'\)/)[1];
  let directory = path.join(root, 'routes');
  for (const part of importPath.split('/')) {
    if (part === '..') { directory = path.dirname(directory); continue; }
    const filename = part === 'assetWorkbook' ? `${part}.js` : part;
    assert(fs.readdirSync(directory).includes(filename), `Import case mismatch: ${filename}`);
    directory = path.join(directory, filename);
  }
});

test('Excel export uses the overview valuation and restricts data to the active group', async () => {
  const { state, route } = setup();
  state.assets = [currentAsset({ secure_note: 'SECRET' })];
  state.inventories = [{ inventoryMonth: new Date('2026-09-01'), items: [{ asset: assetId, amount: 350000, amountYen: 350000 }] }];
  const res = response();
  res.headers = {};
  res.setHeader = (name, value) => { res.headers[name] = value; };
  await route('get', '/export/excel').at(-1)(request(), res);
  assert.match(res.headers['Content-Type'], /spreadsheetml/);
  assert.match(res.headers['Content-Disposition'], /attachment;.*xlsx/);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  const ExcelJS = require('exceljs');
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(res.body);
  const sheet = workbook.getWorksheet('資産管理');
  assert.equal(sheet.getCell('E5').value, 350000);
  assert.equal(sheet.getCell('E7').value, 350000);
  assert.equal(sheet.getCell('C18').value, '普通預金');
  assert.equal(sheet.getCell('E19').value, 350000);
  assert.equal(sheet.getCell('E18').alignment.horizontal, 'right');
  assert.equal(sheet.getCell('E19').alignment.horizontal, 'right');
  sheet.eachRow(row => row.eachCell(cell => { assert.equal(cell.font.name, 'Meiryo'); assert.equal(cell.font.size, 14); }));
  for (let col = 1; col <= 6; col++) {
    assert.equal(sheet.getRow(19).getCell(col).border.bottom.style, 'thin');
    assert.equal(sheet.getRow(19).getCell(col).border.bottom.color.argb, 'FF000000');
  }
  assert.equal(sheet.pageSetup.paperSize, 9);
  assert.equal(sheet.pageSetup.orientation, 'portrait');
  assert.equal(sheet.pageSetup.fitToPage, true);
  assert.equal(sheet.pageSetup.fitToWidth, 1);
  assert.equal(sheet.pageSetup.fitToHeight, 0);
  for (const [side, cm] of Object.entries({ left: 0.5, right: 0.5, top: 0.2, bottom: 0.2 })) {
    assert(Math.abs(sheet.pageSetup.margins[side] * 2.54 - cm) < 0.00001);
  }
  assert.notEqual(sheet.getCell('A7').fill.fgColor.argb, sheet.getCell('A8').fill.fgColor.argb);
  assert(!JSON.stringify(sheet.model).includes('SECRET'));
  assert.equal(state.queries[0][1].group, 'group-a');
  assert.equal(state.queries[1][1].group, 'group-a');
  const missing = request(); missing.session = {};
  const absent = response(); await route('get', '/export/excel').at(-1)(missing, absent);
  assert.equal(absent.redirectTo, '/group_list');
});

test('Excel export supports empty assets and negative totals', async () => {
  const { buildAssetWorkbook } = require('../Utils/assetWorkbook');
  for (const totalYen of [0, -50000]) {
    const workbook = buildAssetWorkbook({ assets: [], totalYen, totalByCf: { 負債: totalYen }, latestInventory: null });
    const buffer = await workbook.xlsx.writeBuffer();
    const copy = new (require('exceljs').Workbook)(); await copy.xlsx.load(buffer);
    assert.equal(copy.worksheets[0].getCell('E5').value, totalYen);
    assert.equal(copy.worksheets[0].getCell('E13').value, totalYen);
    assert.match(copy.worksheets[0].getCell('A18').value, /まだ登録/);
  }
});


test('edits after inventory appear in overview and Excel, while a later inventory takes priority', async () => {
  for (const stock of [false, true]) {
    const { state, route } = setup({ stockPrice: 1500 });
    state.assets = [currentAsset({ amount: stock ? 20 : 450000, amountEditedAt: new Date('2026-11-02'),
      ...(stock ? { asset_item: '株式', monetary_unit: '数量', code: '1234' } : {}) })];
    state.inventories = [{ inventoryMonth: new Date('2026-09-01'), updatedAt: new Date('2026-10-01'),
      items: [{ asset: assetId, amount: 10, amountYen: 10000 }] }];
    const expected = stock ? 30000 : 450000;
    const res = response(); await route('get', '/display').at(-1)(request(), res);
    assert.equal(res.locals.totalYen, expected);
    assert.equal(res.locals.assets[0].amount, stock ? 20 : 450000);
    assert.equal(res.locals.totalByCf['金融資産'], expected);
    assert.equal(state.inventories[0].items[0].amountYen, 10000);
    const exported = response(); exported.setHeader = () => {};
    await route('get', '/export/excel').at(-1)(request(), exported);
    const workbook = new (require('exceljs').Workbook)(); await workbook.xlsx.load(exported.body);
    assert.equal(workbook.worksheets[0].getCell('E19').value, expected);
    state.inventories[0].updatedAt = new Date('2026-12-01');
    const later = response(); await route('get', '/display').at(-1)(request(), later);
    assert.equal(later.locals.assets[0].amount, 10);
    assert.equal(later.locals.totalYen, stock ? 15000 : 10000);
  }
});

test('successful edits navigate to a fresh document even from the asset list URL', async () => {
  const ui = clientFixture(); await ui.doc.emit('DOMContentLoaded');
  ui.win.location.href = '/asset/display#assetList';
  await ui.row.emit('contextmenu', { preventDefault() {}, clientX: 10, clientY: 10 });
  await ui.ids.assetRowEdit.emit('click');
  ui.ids.content.value = '保存した名称';
  await ui.ids.assetForm.emit('submit', { preventDefault() {} });
  assert.equal(ui.requests[0].url, `/asset/update/${assetId}`);
  assert.match(ui.win.location.href, /^\/asset\/display\?saved=\d+#assetList$/);
  assert.equal(ui.ids.assetForm.dataset.saving, '0');
});

 test('registrant changes accept group members and reject outsiders', async () => {
  const { state, route } = setup(); state.assets = [currentAsset()];
  const update = route('post', '/update/:id').at(-1);
  const accepted = response();
  await update(request({ ...assetData, createdBy: assetId }), accepted);
  assert.equal(accepted.body.ok, true);
  assert.equal(state.queries.find(item => item[0] === 'update')[2].createdBy, assetId);
  state.queries = [];
  for (const createdBy of [inventoryId, 'invalid', '']) {
    const rejected = response();
    await update(request({ ...assetData, createdBy }), rejected);
    assert.equal(rejected.statusCode, 400);
  }
  assert.equal(state.queries.length, 0);
});


test('category default order and saved order are shared by overview and history detail', async () => {
  const { state, route } = setup();
  const categories = ['負債', '無形資産', '実物資産', '金融資産'];
  state.assets = categories.map((asset_cf, i) => currentAsset({ _id: String(i + 1).padStart(24, '0'), asset_cf, content: asset_cf }));
  state.inventories = [{ inventoryMonth: new Date('2026-09-01'), items: state.assets.map(asset => ({ asset: asset._id, asset_cf: asset.asset_cf, content: asset.content })) }];
  for (const url of ['/display', '/history/:id']) {
    const res = response(); await route('get', url).at(-1)(request(), res);
    assert.deepEqual(Array.from(res.locals.assets || res.locals.items, item => item.asset_cf), [...categories].reverse());
  }
  state.assets[0] = currentAsset({ ...state.assets[0], displayOrder: 0 });
  for (const url of ['/display', '/history/:id']) {
    const res = response(); await route('get', url).at(-1)(request(), res);
    assert.equal((res.locals.assets || res.locals.items)[0].asset_cf, '負債');
  }
});

test('order saves group scoped positions and rejects incomplete, duplicate and foreign IDs', async () => {
  const { state, route } = setup(); state.assets = [currentAsset(), currentAsset({ _id: inventoryId })];
  const handler = route('post', '/order').at(-1);
  for (const ids of [[assetId], [assetId, assetId], [assetId, '507f1f77bcf86cd799439099'], ['invalid']]) {
    const res = response(); await handler(request({ ids }), res);
    assert(res.statusCode >= 400); assert(!state.queries.some(q => q[0] === 'bulk'));
  }
  const res = response(); await handler(request({ ids: [inventoryId, assetId] }), res);
  assert.equal(res.body.ok, true);
  const operations = state.queries.find(q => q[0] === 'bulk')[1];
  assert.equal(operations[0].updateOne.filter.group, 'group-a');
  assert.equal(operations[0].updateOne.filter._id, inventoryId);
  assert.equal(operations[1].updateOne.update.$set.displayOrder, 1);
});


test('Excel financial breakdown matches displayed yen values and keeps the list below all subtotals', async () => {
  const { buildAssetWorkbook } = require('../Utils/assetWorkbook');
  const assets = [
    { ...assetData, amountYen: 100 }, { ...assetData, amountYen: 250 },
    { ...assetData, asset_item: '定期預金', amountYen: 1000 },
    { ...assetData, asset_item: '株式', amountYen: 500 },
    { ...assetData, asset_item: '為替', amountYen: 150 },
    { ...assetData, asset_cf: '負債', amountYen: -200 }
  ];
  const workbook = buildAssetWorkbook({ assets, totalYen: 1800, totalByCf: { 金融資産: 2000, 負債: -200 } });
  const copy = new (require('exceljs').Workbook)();
  await copy.xlsx.load(await workbook.xlsx.writeBuffer());
  const sheet = copy.worksheets[0];
  assert.deepEqual([8, 9, 10, 11].map(row => [sheet.getCell(`A${row}`).value, sheet.getCell(`E${row}`).value]),
    [['普通預金 小計', 350], ['定期預金 小計', 1000], ['株式 小計', 500], ['為替 小計', 150]]);
  assert.equal(sheet.getCell('E7').value, 2000);
  assert.equal(sheet.getCell('A17').value, '資産一覧');
  assert.equal(sheet.getCell('C19').value, '普通預金');
  assert.equal(sheet.getCell('E20').value, 100);
  assert.equal(sheet.getCell('A8').alignment.indent, 1);
  sheet.eachRow(row => row.eachCell(cell => { assert.equal(cell.font.name, 'Meiryo'); assert.equal(cell.font.size, 14); }));
});
