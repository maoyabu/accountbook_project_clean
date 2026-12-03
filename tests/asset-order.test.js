const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

function fixture(failure = false) {
  const element = () => ({
    events: {}, dataset: {}, className: '',
    classList: { add() {}, remove() {} },
    addEventListener(type, fn) { (this.events[type] ||= []).push(fn); },
    emit(type, event = {}) { for (const fn of this.events[type] || []) fn(event); },
    focus() {},
    getBoundingClientRect() { const top = rows.indexOf(this) * 100; return { top, bottom: top + 100, height: 100 }; }
  });
  const rows = ['a', 'b', 'c'].map(id => {
    const row = element(); row.dataset = { id, assetCf: '金融資産', subcategory: '普通預金' };
    row.handle = element(); row.querySelector = () => row.handle;
    Object.defineProperty(row, 'nextSibling', { get: () => rows[rows.indexOf(row) + 1] || null });
    return row;
  });
  const initial = [...rows]; const list = element(); let captured;
  list.setPointerCapture = id => { captured = id; };
  list.hasPointerCapture = id => captured === id;
  list.releasePointerCapture = id => { captured = undefined; list.emit('lostpointercapture', { pointerId: id }); };
  list.querySelectorAll = selector => selector === '.asset-management-row' ? rows : [];
  list.insertBefore = (row, other) => {
    if (!rows.includes(row)) return;
    rows.splice(rows.indexOf(row), 1);
    rows.splice(other ? rows.indexOf(other) : rows.length, 0, row);
    // Moving a captured DOM element loses capture; the stationary list must retain it.
    if (captured !== undefined && row.handle.hasPointerCapture?.(captured)) row.handle.emit('lostpointercapture', { pointerId: captured });
  };
  list.appendChild = row => list.insertBefore(row, null);
  const status = element(); let ready; const requests = [];
  vm.runInNewContext(fs.readFileSync(require.resolve('../public/js/assetOrder.js'), 'utf8'), {
    document: { addEventListener(type, fn) { ready = fn; }, getElementById: id => id === 'sortableAssets' ? list : status, createElement: element },
    window: { innerHeight: 800, scrollBy() {} },
    fetch: async (url, options) => { requests.push({ url, ids: JSON.parse(options.body).ids }); return { ok: !failure, json: async () => ({ ok: !failure, message: '保存失敗' }) }; }
  });
  ready();
  const event = y => ({ pointerId: 1, button: 0, clientY: y, preventDefault() {}, stopPropagation() {} });
  return { initial, rows, list, status, requests, event };
}

test('drag survives moving its row and saves the final order once on release', async () => {
  const ui = fixture();
  ui.initial[0].handle.emit('pointerdown', ui.event(50));
  assert(ui.list.hasPointerCapture(1));
  ui.list.emit('pointermove', ui.event(180));
  ui.list.emit('pointermove', ui.event(280));
  assert.deepEqual(ui.rows.map(r => r.dataset.id), ['b', 'c', 'a']);
  ui.list.emit('pointerup', ui.event(280));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(ui.requests, [{ url: '/asset/order', ids: ['b', 'c', 'a'] }]);
  assert.equal(ui.status.textContent, '並び順を保存しました。');
});

test('cancelled drag and failed saves restore the original order', async () => {
  for (const failure of [false, true]) {
    const ui = fixture(failure);
    ui.initial[0].handle.emit('pointerdown', ui.event(50));
    ui.list.emit('pointermove', ui.event(280));
    ui.list.emit(failure ? 'pointerup' : 'pointercancel', ui.event(280));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(ui.rows, ui.initial);
    assert.equal(ui.requests.length, failure ? 1 : 0);
    if (failure) assert.equal(ui.status.textContent, '保存失敗');
  }
});
