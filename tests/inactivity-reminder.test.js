const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ejs = require('ejs');
const cheerio = require('cheerio');
const {
  resolveRecipientName,
  daysSinceLastEntry,
  shouldSendInactivityReminder,
  buildInactivityReminderMail
} = require('../Utils/inactivityReminder');

const templatePath = path.join(__dirname, '..', 'Utils', 'templates', 'aweekReminder.ejs');
const render = async (mail) => {
  const $ = cheerio.load(await ejs.renderFile(templatePath, mail.templateData));
  return $('.email-container').last().text().replace(/\s+/g, ' ').trim();
};

test('宛名は 表示名 → ユーザー名 の順で、空なら空文字', () => {
  assert.equal(resolveRecipientName({ displayname: '太郎', username: 'taro01' }), '太郎');
  assert.equal(resolveRecipientName({ displayname: '  ', username: 'taro01' }), 'taro01');
  assert.equal(resolveRecipientName({ username: 'taro01' }), 'taro01');
  assert.equal(resolveRecipientName({}), '');
});

test('最終入力日の日数と送信条件', () => {
  const now = new Date('2026-12-13T08:00:00+09:00');
  assert.equal(daysSinceLastEntry(null, now), null);
  assert.equal(daysSinceLastEntry('invalid', now), null);
  assert.equal(daysSinceLastEntry(new Date('2026-12-10T00:00:00+09:00'), now), 3);
  assert.equal(shouldSendInactivityReminder(null, 3), true);
  assert.equal(shouldSendInactivityReminder(2, 3), false);
  assert.equal(shouldSendInactivityReminder(3, 3), true);
});

const cases = [
  { label: '名前あり・入力あり', name: '太郎', days: 5 },
  { label: '名前あり・入力なし', name: '太郎', days: null },
  { label: '名前なし・入力あり', name: '', days: 5 },
  { label: '名前なし・入力なし', name: '', days: null }
];

for (const c of cases) {
  test(`文面: ${c.label}`, async () => {
    const mail = buildInactivityReminderMail({ name: c.name, days: c.days, url: 'https://example.test' });
    const body = await render(mail);
    console.log(`\n[${c.label}]\n件名: ${mail.subject}\n本文: ${body}`);
    for (const text of [mail.subject, body]) {
      assert.ok(!text.includes('undefined'));
      assert.ok(!text.includes('Infinity'));
      assert.ok(!text.includes('null'));
    }
    if (c.name) {
      assert.ok(mail.subject.includes('太郎さん、'));
      assert.ok(body.includes('太郎さん、'));
    } else {
      assert.ok(!mail.subject.includes('さん'));
      assert.ok(!body.includes('さん、'));
    }
    if (c.days === null) assert.ok(!/\d+ ?日が経過/.test(body));
    else assert.ok(body.includes('5 日が経過'));
  });
}
