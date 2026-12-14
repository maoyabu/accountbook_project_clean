const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ejs = require('ejs');
const cheerio = require('cheerio');

const templatePath = path.join(__dirname, '..', 'views', 'admin', 'top.ejs');
const render = (data) => ejs.renderFile(templatePath, {
  layout: () => {},
  commonMenus: [{ href: '/admin/users', icon: 'fa-user-shield', title: 'ユーザー管理', description: 'ユーザーの管理' }],
  menus: [
    { href: '/admin/info', icon: 'fa-bullhorn', title: 'お知らせ管理', description: 'お知らせの追加' },
    { href: '/admin/logs', icon: 'fa-wave-square', title: 'ログ管理', description: 'ログの確認' }
  ],
  stats: [
    { icon: 'fa-users', value: 1234, label: '登録ユーザー数', href: '/admin/users' },
    { icon: 'fa-comments', value: 2, label: '未対応のお問合せ', href: '/admin/inquiries', alert: true }
  ],
  systemStatus: { ok: true, text: '稼働中', detail: 'システム状態', href: '/admin/logs?tab=jobs' },
  ...data
});

test('管理画面トップ: メニューカードと件数カードを表示する', async () => {
  const $ = cheerio.load(await render());
  assert.equal($('.admin-card--primary').attr('href'), '/admin/users');
  assert.deepEqual($('.admin-dash__grid').eq(1).find('.admin-card__name').map((_, el) => $(el).text()).get(), ['お知らせ管理', 'ログ管理']);
  assert.equal($('.admin-stat').first().find('.admin-stat__value').text(), '1,234');
  assert.ok($('.admin-stat').eq(1).hasClass('admin-stat--alert'));
  assert.equal($('.admin-stat').last().find('.admin-stat__value').text(), '稼働中');
});

test('管理画面トップ: 定期処理にエラーがあれば「要確認」でサーバー動作ログへ誘導する', async () => {
  const $ = cheerio.load(await render({
    systemStatus: { ok: false, text: '要確認', detail: '直近24時間のエラー 3件', href: '/admin/logs?tab=history&serverStatus=problem' }
  }));
  const card = $('.admin-stat').last();
  assert.ok(card.hasClass('admin-stat--alert'));
  assert.equal(card.attr('href'), '/admin/logs?tab=history&serverStatus=problem');
  assert.match(card.text(), /直近24時間のエラー 3件/);
});

test('管理画面トップ: タイトルと、外部サイトのデータ管理は別タブで開く', async () => {
  const $ = cheerio.load(await render({
    commonMenus: [
      { href: '/admin/users', icon: 'fa-user-shield', title: 'ユーザー管理', description: 'ユーザーの管理' },
      { href: 'https://www.7daysplan.jp/admin/common/data', icon: 'fa-database', title: 'データ管理', description: 'データ管理', external: true, tone: 'yellow' }
    ]
  }));
  assert.equal($('h1.admin-dash__title').text().trim(), 'All About meシステム管理');
  const cards = $('.admin-dash__grid').first().find('.admin-card');
  assert.ok(cards.eq(0).hasClass('admin-card--primary'));
  assert.ok(cards.eq(1).hasClass('admin-card--yellow'));
  assert.ok(!cards.eq(1).hasClass('admin-card--primary'));
  assert.equal(cards.eq(0).attr('target'), undefined);
  assert.equal(cards.eq(1).attr('href'), 'https://www.7daysplan.jp/admin/common/data');
  assert.equal(cards.eq(1).attr('target'), '_blank');
  assert.equal(cards.eq(1).attr('rel'), 'noopener noreferrer');
});
