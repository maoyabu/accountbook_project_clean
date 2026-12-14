const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ejs = require('ejs');
const cheerio = require('cheerio');

const adminDir = path.join(__dirname, '..', 'views', 'admin');
const partial = path.join(__dirname, '..', 'views', 'partials', 'adminBreadcrumb.ejs');

test('トップ以外の管理画面にはすべてパンくずがある', () => {
  const missing = fs.readdirSync(adminDir)
    .filter(file => file.endsWith('.ejs') && file !== 'top.ejs')
    .filter(file => !fs.readFileSync(path.join(adminDir, file), 'utf8').includes("include('../partials/adminBreadcrumb'"));
  assert.deepEqual(missing, []);
});

test('管理画面のテンプレートはすべてコンパイルできる', () => {
  for (const file of fs.readdirSync(adminDir).filter(f => f.endsWith('.ejs'))) {
    const filename = path.join(adminDir, file);
    assert.doesNotThrow(() => ejs.compile(fs.readFileSync(filename, 'utf8'), { filename }), file);
  }
});

test('パンくず: 先頭はAll About meシステム管理トップ、途中はリンク、最後は現在のページ', async () => {
  const $ = cheerio.load(await ejs.renderFile(partial, {
    items: [{ label: 'お知らせ管理', href: '/admin/info' }, { label: 'お知らせ編集' }]
  }));
  const items = $('.breadcrumb-item');
  assert.equal(items.length, 3);
  assert.equal(items.eq(0).find('a').attr('href'), '/admin');
  assert.equal(items.eq(0).text().trim(), 'All About meシステム管理トップ');
  assert.equal(items.eq(1).find('a').attr('href'), '/admin/info');
  assert.ok(items.eq(2).hasClass('active'));
  assert.equal(items.eq(2).find('a').length, 0);
  assert.equal(items.eq(2).text().trim(), 'お知らせ編集');
});
