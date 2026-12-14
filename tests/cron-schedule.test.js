const test = require('node:test');
const assert = require('node:assert/strict');
const { createStaggerPlanner } = require('../Utils/cronSchedule');

const TZ = 'Asia/Tokyo';

test('同じ時刻の処理は登録順に1分ずつずらす', () => {
  const plan = createStaggerPlanner();
  assert.equal(plan('0 8 * * *', TZ), '0 8 * * *');
  assert.equal(plan('0 8 * * *', TZ), '1 8 * * *');
  assert.equal(plan('0 8 * * *', TZ), '2 8 * * *');
});

test('同時に動かない処理はずらさない', () => {
  const plan = createStaggerPlanner();
  assert.equal(plan('0 8 * * *', TZ), '0 8 * * *');
  assert.equal(plan('0 10 * * *', TZ), '0 10 * * *');
  assert.equal(plan('10 3 * * *', TZ), '10 3 * * *');
  assert.equal(plan('0 9 1 * *', TZ), '0 9 1 * *');
});

test('毎時の処理は毎日の処理と重なる分を避け、その時間の10分以内に収める', () => {
  const plan = createStaggerPlanner();
  assert.equal(plan('0 * * * *', TZ), '0 * * * *');
  assert.equal(plan('0 * * * *', TZ), '1 * * * *');
  assert.equal(plan('0 8 * * *', TZ), '2 8 * * *');
  assert.equal(plan('0 8 * * *', TZ), '3 8 * * *');
});

test('毎月1日の処理と毎週月曜の処理は同じ日になりうるのでずらす', () => {
  const plan = createStaggerPlanner();
  assert.equal(plan('0 9 1 * *', TZ), '0 9 1 * *');
  assert.equal(plan('0 9 * * 1', TZ), '1 9 * * 1');
});

test('分が間隔指定の処理やタイムゾーン違いはそのまま', () => {
  const plan = createStaggerPlanner();
  assert.equal(plan('*/10 * * * *', TZ), '*/10 * * * *');
  assert.equal(plan('0 8 * * *', TZ), '0 8 * * *');
  assert.equal(plan('0 8 * * *', 'UTC'), '0 8 * * *');
});

test('空きがなければ元の時刻で登録する', (t) => {
  t.mock.method(console, 'warn', () => {});
  const plan = createStaggerPlanner({ maxStaggerMinutes: 2 });
  assert.equal(plan('58 8 * * *', TZ), '58 8 * * *');
  assert.equal(plan('58 8 * * *', TZ), '59 8 * * *');
  assert.equal(plan('58 8 * * *', TZ), '58 8 * * *');
});
