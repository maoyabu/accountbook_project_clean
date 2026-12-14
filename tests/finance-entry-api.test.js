// iOS アプリ向け新規登録 API（GET /api/finance/entry/options・POST /api/finance/entry）と
// Web と共通の保存処理（Utils/financeEntryService.js）のテスト。データベースは使わない。
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const { createFinanceEntryService } = require('../Utils/financeEntryService');

const GROUP = '64b000000000000000000001';
const OTHER_GROUP = '64b000000000000000000002';
const USER = '64a000000000000000000001';

// 保存されたものと重複判定の問い合わせを記録する偽のモデル
function fakeDeps({ existing = false, paymentItems = ['現金', '楽天カード'] } = {}) {
  const saved = [];
  const logs = [];
  const duplicateQueries = [];
  function Finance(doc) { Object.assign(this, doc); this._id = 'new-id'; }
  Finance.prototype.save = async function save() { saved.push({ ...this }); return this; };
  Finance.findOne = async (query) => { duplicateQueries.push(query); return existing ? { _id: 'old' } : null; };
  const PaymentItem = { find: () => ({ sort: async () => paymentItems.map(paymentItem => ({ paymentItem })) }) };
  const deps = {
    Finance,
    PaymentItem,
    getFinanceEditableGroupsForUser: async () => ({ availableGroups: [{ _id: GROUP, group_name: '家族' }], availableGroupIds: new Set([GROUP]) }),
    getGroupFiscalStartMonth: async () => 1,
    resolveFiscalYearForValue: value => Number(String(value).slice(0, 4)),
    buildFinanceFormOptions: async () => ({
      ex_cfs: ['Please Choice', '食費', '日用品'], in_items: ['給与'], dedu_cfs: ['所得税'], saving_cfs: ['積立'],
      allUsers: [{ _id: USER, username: 'taro', groups: [GROUP] }], common_tags: []
    }),
    buildDuplicateQuery: payload => ({ user: payload.user, group: payload.group, cf: payload.cf, amount: payload.amount }),
    logAction: async entry => { logs.push(entry.action); }
  };
  return { deps, saved, logs, duplicateQueries };
}

const goodValues = { groupId: GROUP, userId: USER, date: '2026-12-14', cf: '支出', category: '食費', sub_tag: 'スーパー', content: ' 夕食の材料 ', amount: '1280', payment_type: '楽天カード' };
const reqFor = (user = {}) => ({ user: { _id: USER, username: 'taro', ...user } });

test('service: 正しい入力なら保存し、詳細区分は収支区分に応じた欄に入る', async () => {
  const { deps, saved, logs } = fakeDeps();
  const service = createFinanceEntryService(deps);
  const { status, body } = await service.save({ req: reqFor(), values: goodValues });
  assert.equal(status, 200);
  assert.deepEqual(body, { ok: true, id: 'new-id' });
  assert.equal(saved.length, 1);
  assert.equal(saved[0].expense_item, '食費');
  assert.equal(saved[0].income_item, '');
  assert.equal(saved[0].content, '夕食の材料');
  assert.equal(saved[0].amount, 1280);
  assert.equal(saved[0].payment_type, '楽天カード');
  assert.equal(saved[0].user, USER);
  assert.equal(saved[0].group, GROUP);
  assert.equal('sub_tag' in saved[0], false, 'タグ入力が無効なユーザーはタグを保存しない');
  assert.deepEqual(logs, ['登録']);
});

test('service: タグ入力が有効なユーザーはタグも保存する（100文字まで）', async () => {
  const { deps, saved } = fakeDeps();
  const service = createFinanceEntryService(deps);
  const req = reqFor({ financeTagRegistrationEnabled: true, financeTagInputEnabled: true });
  await service.save({ req, values: { ...goodValues, sub_tag: 'あ'.repeat(120) } });
  assert.equal(saved[0].sub_tag.length, 100);
});

test('service: 入力に誤りがあれば 400 と項目ごとのメッセージを返し、保存しない', async () => {
  const { deps, saved } = fakeDeps();
  const service = createFinanceEntryService(deps);
  const { status, body } = await service.save({ req: reqFor(), values: { ...goodValues, category: '果物', content: ' ', amount: '千円', payment_type: 'cash' } });
  assert.equal(status, 400);
  assert.deepEqual(body.errors, {
    category: '詳細区分を選んでください',
    content: '内容を入力してください',
    amount: '金額を数字で入力してください',
    payment_type: '使用者の支払種別を選んでください'
  });
  const badDate = await service.save({ req: reqFor(), values: { ...goodValues, date: '2026-02-30' } });
  assert.equal(badDate.status, 400);
  assert.equal(badDate.body.errors.date, '有効な年月日を入力してください');
  assert.equal(saved.length, 0);
});

test('service: 同じ内容があれば 409。confirmDuplicate なら保存する', async () => {
  const { deps, saved } = fakeDeps({ existing: true });
  const service = createFinanceEntryService(deps);
  const first = await service.save({ req: reqFor(), values: goodValues });
  assert.equal(first.status, 409);
  assert.deepEqual(first.body, { ok: false, duplicate: true, message: '同じ内容の入力があります。この内容で保存しますか？' });
  assert.equal(saved.length, 0);
  const second = await service.save({ req: reqFor(), values: goodValues, confirmDuplicate: true });
  assert.equal(second.body.ok, true);
  assert.equal(saved.length, 1);
});

test('service: 使えないグループは 403 を投げる', async () => {
  const { deps } = fakeDeps();
  const service = createFinanceEntryService(deps);
  await assert.rejects(service.save({ req: reqFor(), values: { ...goodValues, groupId: OTHER_GROUP } }), err => err.status === 403 && err.code === 'forbidden_group');
  await assert.rejects(service.context({ _id: USER }, 'not-an-id', USER, '2026-12-14'), err => err.status === 403);
});

test('service: 選択肢は Please Choice を除き、支払種別は使用者のもの', async () => {
  const { deps } = fakeDeps();
  const service = createFinanceEntryService(deps);
  const options = await service.context({ _id: USER }, GROUP, USER, '2026-12-14');
  assert.deepEqual(options.categories, { 支出: ['食費', '日用品'], 収入: ['給与'], 控除: ['所得税'], 貯蓄: ['積立'] });
  assert.deepEqual(options.payments, ['現金', '楽天カード']);
  assert.equal(options.userId, USER);
});

const startApp = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/finance', require('../routes/api/apiFinance'));
  const server = app.listen(0);
  return { server, base: `http://127.0.0.1:${server.address().port}` };
};

test('API: 新規登録の2本は、ログインしていないと 401', async () => {
  const { server, base } = startApp();
  try {
    for (const [method, url] of [['GET', '/api/finance/entry/options?group=x'], ['POST', '/api/finance/entry']]) {
      const res = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json' }, body: method === 'GET' ? undefined : '{}' });
      assert.equal(res.status, 401, `${method} ${url}`);
      assert.equal((await res.json()).error, 'unauthorized');
    }
  } finally {
    server.close();
  }
});

test('API: 新規登録のルートが登録されている', () => {
  const router = require('../routes/api/apiFinance');
  const routes = router.stack.filter(layer => layer.route).map(layer => `${Object.keys(layer.route.methods)[0].toUpperCase()} ${layer.route.path}`);
  assert.ok(routes.includes('GET /entry/options'));
  assert.ok(routes.includes('POST /entry'));
});
