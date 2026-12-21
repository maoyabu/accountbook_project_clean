// iOS アプリ向けレシート API（routes/api/apiFinance.js）と共通処理（Utils/receipt/service.js）のテスト。
// データベースを使わずに確かめられる範囲：保存データの検証、認証が必要なこと、ルートがあること。
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const { parseReceiptSubmission } = require('../Utils/receipt/service');

const allowed = new Set(['食費（食材）', '日用品費']);

test('service: API のオブジェクトでも Web の JSON 文字列でも同じように検証する', () => {
  const data = {
    items: [
      { name: 'だんご', quantity: 5, unitPrice: 200, discount: 0, price: 1000, category: '食費（食材）' },
      { name: '洗剤', quantity: 1, unit_price: 348, discount: 50, price: 298, category: '日用品費' }
    ],
    externalTax: '104'
  };
  const fromObject = parseReceiptSubmission(data, allowed);
  const fromString = parseReceiptSubmission(JSON.stringify(data), allowed);
  assert.deepEqual(fromObject, fromString);
  assert.equal(fromObject.externalTax, 104);
  assert.deepEqual(fromObject.items[0], { name: 'だんご', category: '食費（食材）', price: 1000, quantity: 5, unit_price: 200, discount: 0 });
  assert.equal(fromObject.items[1].unit_price, 348, 'unit_price（スネークケース）も受け付ける');
});

test('service: 予算項目が一覧にない・商品名がない・明細が多すぎる場合は保存しない', () => {
  assert.match(parseReceiptSubmission({ items: [{ name: 'りんご', price: 100, category: '果物' }] }, allowed).error, /予算項目を選んで/);
  assert.match(parseReceiptSubmission({ items: [{ name: '', price: 100, category: '日用品費' }] }, allowed).error, /商品名が空/);
  assert.match(parseReceiptSubmission({ items: [] }, allowed).error, /明細がありません/);
  assert.match(parseReceiptSubmission('{壊れた', allowed).error, /明細がありません/);
  const many = Array.from({ length: 301 }, (_, i) => ({ name: `品${i}`, price: 1, category: '日用品費' }));
  assert.match(parseReceiptSubmission({ items: many }, allowed).error, /300件まで/);
});

const startApp = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/finance', require('../routes/api/apiFinance'));
  app.use('/api', require('../routes/api/apiCategoryMapping'));
  const server = app.listen(0);
  return { server, base: `http://127.0.0.1:${server.address().port}` };
};

test('API: レシートの3本と分類マッピングは、ログインしていないと 401', async () => {
  const { server, base } = startApp();
  try {
    const requests = [
      ['GET', '/api/finance/receipt/categories?group=x'],
      ['POST', '/api/finance/receipt/analyze'],
      ['POST', '/api/finance/receipt'],
      ['GET', '/api/category-mapping?group=x'],
      ['PUT', '/api/category-mapping'],
      ['POST', '/api/finance'],
      ['GET', '/api/finance?group=x'],
      ['GET', '/api/finance/sub-tags?group=x'],
      ['GET', '/api/finance/masters?group=x&year=2026'],
      ['GET', '/api/finance/recent?group=x&receipts=1'],
      ['DELETE', '/api/finance/receipt/000000000000000000000000'],
      ['GET', '/api/finance/receipt/000000000000000000000000'],
      ['PUT', '/api/finance/receipt/000000000000000000000000']
    ];
    for (const [method, url] of requests) {
      const res = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json' }, body: method === 'GET' ? undefined : '{}' });
      assert.equal(res.status, 401, `${method} ${url}`);
      assert.equal((await res.json()).error, 'unauthorized');
    }
    // 不正なトークンも 401
    const res = await fetch(`${base}/api/finance/receipt/categories?group=x`, { headers: { Authorization: 'Bearer invalid' } });
    assert.equal(res.status, 401);
    // 分類マッピングの認証は、/api の他のパスにはかからない
    const other = await fetch(`${base}/api/no-such-endpoint`);
    assert.equal(other.status, 404);
  } finally {
    server.close();
  }
});

test('API: レシートのルートが登録されている', () => {
  const router = require('../routes/api/apiFinance');
  const routes = router.stack.filter(l => l.route).map(l => `${Object.keys(l.route.methods)[0].toUpperCase()} ${l.route.path}`);
  ['GET /receipt/categories', 'POST /receipt/analyze', 'POST /receipt', 'DELETE /receipt/:receiptId'].forEach(r => assert.ok(routes.includes(r), r));
  // レシートの削除は /:id の削除より先に登録する
  assert.ok(routes.indexOf('DELETE /receipt/:receiptId') < routes.indexOf('DELETE /:id'));
  // レシートの編集（取得・更新）。/receipt/categories・/receipt/ai-settings を先に登録して、ID と取り違えないようにする
  ['GET /receipt/:receiptId', 'PUT /receipt/:receiptId'].forEach(r => assert.ok(routes.includes(r), r));
  assert.ok(routes.indexOf('GET /receipt/categories') < routes.indexOf('GET /receipt/:receiptId'));
  assert.ok(routes.indexOf('GET /receipt/ai-settings') < routes.indexOf('GET /receipt/:receiptId'));
  assert.ok(routes.indexOf('PUT /receipt/ai-settings') < routes.indexOf('PUT /receipt/:receiptId'));
});
