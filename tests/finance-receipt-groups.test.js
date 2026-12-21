const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ejs = require('ejs');
const cheerio = require('cheerio');
const { groupFinanceRows, findFinanceListRows } = require('../Utils/financeReceiptGroups');

const user = { _id: 'u1', displayname: '太郎' };
const row = (id, extra = {}) => ({ _id: id, cf: '支出', date: new Date('2026-12-20'), content: 'スーパー', payment_type: '現金', amount: 100, user, ...extra });

test('groupFinanceRows merges rows of the same receipt and keeps order', () => {
  const rows = groupFinanceRows([
    row('a', { receipt: 'r1', expense_item: '副食物費', amount: 1200 }),
    row('b', { content: '電車', expense_item: '交通費', amount: 300 }),
    row('c', { receipt: 'r1', expense_item: '日用品', amount: 450 }),
    row('d', { receipt: 'r2', expense_item: '副食物費', amount: 80 })
  ]);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].isReceiptGroup, true);
  assert.equal(rows[0].receiptId, 'r1');
  assert.equal(rows[0].amount, 1650);
  assert.deepEqual(rows[0].receiptEntries.map(e => [e.id, e.category, e.amount]), [['a', '副食物費', 1200], ['c', '日用品', 450]]);
  assert.equal(rows[1]._id, 'b');
  assert.equal(rows[1].isReceiptGroup, undefined);
  assert.deepEqual(groupFinanceRows([row('x', { receipt: 'r9', tags: [{ name: 'にんじん', category: '副食物費', price: 98 }] })])[0].receiptEntries[0].tags,
    [{ name: 'にんじん', category: '副食物費', price: 98 }]);
  assert.equal(rows[2].receiptEntries.length, 1);
});

test('findFinanceListRows counts and limits receipts as one entry', async () => {
  const docs = [row('a', { receipt: 'r1' }), row('b'), row('c', { receipt: 'r1' })];
  const calls = [];
  const Finance = {
    aggregate: async (pipeline) => {
      calls.push(pipeline);
      const hasCount = pipeline.some(stage => stage.$count);
      if (hasCount) return [{ count: 2 }];
      assert.deepEqual(pipeline.at(-1), { $limit: 20 });
      assert.deepEqual(pipeline[1].$group._id, { $ifNull: ['$receipt', '$_id'] });
      return [{ _id: 'r1', ids: ['c', 'a'] }, { _id: 'b', ids: ['b'] }];
    },
    find: (filter) => {
      const result = docs.filter(d => filter._id.$in.includes(d._id));
      const q = { populate: () => q, then: (resolve, reject) => Promise.resolve(result).then(resolve, reject) };
      return q;
    }
  };
  const { finances, count } = await findFinanceListRows(Finance, { group: 'g' }, { sortCriteria: { update_date: -1 }, limit: 20, populate: ['user'] });
  assert.equal(count, 2);
  assert.equal(finances.length, 2);
  assert.deepEqual(finances[0].receiptEntries.map(e => e.id), ['a', 'c']);
  assert.equal(finances[1]._id, 'b');
  assert.equal(calls[0][1].$group.sortValue.$max, '$update_date');
});

test('notice list renders a receipt as one row with all categories and receipt menu data', () => {
  const filename = path.resolve('views/partials/financeNoticeList.ejs');
  const finances = groupFinanceRows([
    row('a', { receipt: 'r1', expense_item: '副食物費', amount: 1200 }),
    row('c', { receipt: 'r1', expense_item: '日用品', amount: 450 }),
    row('b', { content: '電車', expense_item: '交通費', amount: 300 })
  ]);
  const html = ejs.render(fs.readFileSync(filename, 'utf8'), { finances, currentUser: { _id: 'u1' } }, { filename });
  const $ = cheerio.load(html);
  const rows = $('li.finance-entry-row');
  assert.equal(rows.length, 2);
  const receipt = rows.eq(0);
  assert.equal(receipt.attr('data-receipt-id'), 'r1');
  assert.equal(receipt.find('.finance-notice-amount').text(), '¥1,650');
  assert.deepEqual(receipt.find('.notice-chip-receipt-item').map((i, el) => $(el).text()).get(), ['副食物費 ¥1,200', '日用品 ¥450']);
  assert.equal(receipt.attr('data-finance-receipt-delete-url'), '/finance/receipt/r1');
  assert.deepEqual(JSON.parse(receipt.attr('data-finance-receipt-entries')).map(e => e.url), ['/finance/a/edit', '/finance/c/edit']);
  assert.equal(rows.eq(1).attr('data-finance-edit-url'), '/finance/b/edit');
  assert.equal(rows.eq(1).attr('data-finance-receipt-entries'), undefined);
});

test('a receipt containing another member\'s row is not editable for a non-owner', () => {
  const filename = path.resolve('views/partials/financeNoticeList.ejs');
  const finances = groupFinanceRows([
    row('a', { receipt: 'r1', expense_item: '副食物費' }),
    row('c', { receipt: 'r1', expense_item: '日用品', user: { _id: 'u2' } })
  ]);
  const html = ejs.render(fs.readFileSync(filename, 'utf8'), { finances, currentUser: { _id: 'u1' } }, { filename });
  const $ = cheerio.load(html);
  assert.equal($('li.finance-entry-row').attr('data-finance-edit-url'), undefined);
});

for (const page of ['monthly-detail', 'yearly-detail']) test(`dashboard ${page} renders receipt rows as one row`, () => {
  const filename = path.resolve('views/finance/search_results.ejs');
  const finances = groupFinanceRows([
    row('a', { receipt: 'r1', expense_item: '副食物費', amount: 1200 }),
    row('b', { content: '電車', expense_item: '交通費', amount: 300 }),
    row('c', { receipt: 'r1', expense_item: '日用品', amount: 450 })
  ]);
  const html = ejs.render(fs.readFileSync(filename, 'utf8'), {
    layout() {}, page, finances, count: finances.length, currentUser: { _id: 'u1' }, enableFilterBar: true,
    filters: { scope: 'group', year: 2026, month: 12, cf: '支出', item: '' }, pay_cfs: [], whos: []
  }, { filename });
  const $ = cheerio.load(html);
  assert.equal($('li.finance-entry-row').length, 2);
  assert.equal($('li.finance-receipt-row .finance-notice-amount').text(), '¥1,650');
  assert.match($('h5').first().text(), /2 件/);
});
