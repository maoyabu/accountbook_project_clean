const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ejs = require('ejs');
const cheerio = require('cheerio');

const {
  BUILTIN_SAMPLE_TEMPLATE,
  normalizeMasterItems,
  buildCategoryGroupsFromMaster,
  buildMasterFromLegacy,
  buildPersonalSelectionRows,
  parsePersonalSelection,
  diffMasterItems,
  normalizeTemplateInput,
  toTemplateOptions
} = require('../Utils/budgetMaster');

const views = path.join(__dirname, '..', 'views');

test('組み込みサンプルは依頼の17項目を固定費・変動費・特別費・その他の順で持つ', () => {
  assert.equal(BUILTIN_SAMPLE_TEMPLATE.items.length, 17);
  assert.deepEqual(
    buildCategoryGroupsFromMaster(BUILTIN_SAMPLE_TEMPLATE.items).map(g => [g.name, g.item_names.length]),
    [['固定費', 6], ['変動費', 7], ['特別費', 3], ['その他', 1]]
  );
  assert.equal(BUILTIN_SAMPLE_TEMPLATE.items[0].description, '家賃、住宅ローン、管理費・共益費');
});

test('normalizeMasterItems: 送られた順に並べ、空行と重複を除き、カテゴリー未入力は「その他」にする', () => {
  const items = normalizeMasterItems({
    1: { category: '変動費', item: ' 食費 ', description: 'スーパー' },
    0: { category: '', item: '家賃' },
    2: { category: '固定費', item: '' },
    3: { category: '固定費', item: '食費' }
  }, { useCategories: true });
  assert.deepEqual(items, [
    { display_order: 1, category: 'その他', item: '家賃', description: '' },
    { display_order: 2, category: '変動費', item: '食費', description: 'スーパー' }
  ]);
});

test('normalizeMasterItems: 上位カテゴリーを使わない場合はカテゴリーを空にする', () => {
  const items = normalizeMasterItems([{ category: '固定費', item: '家賃' }], { useCategories: false });
  assert.equal(items[0].category, '');
});

test('buildMasterFromLegacy: これまでの支出予算と上位カテゴリー設定から初期値を作る', () => {
  const master = buildMasterFromLegacy({
    budgetRows: [
      { display_order: 2, expense_item: '外食' },
      { display_order: 1, expense_item: '家賃' },
      { display_order: 3, expense_item: '雑費' }
    ],
    categoryGroups: [
      { target_type: '支出項目', name: '固定費', item_names: ['家賃'] },
      { target_type: '支出項目', name: '変動費', item_names: ['外食'] },
      { target_type: '収入項目', name: '給与', item_names: ['雑費'] }
    ]
  });
  assert.equal(master.use_categories, true);
  assert.deepEqual(master.items.map(r => [r.item, r.category]), [['家賃', '固定費'], ['外食', '変動費'], ['雑費', 'その他']]);

  const flat = buildMasterFromLegacy({ budgetRows: [{ expense_item: '家賃' }] });
  assert.equal(flat.use_categories, false);
  assert.equal(flat.items[0].category, '');
});

test('buildPersonalSelectionRows: 予算がまだない人は全項目を「使う」にする', () => {
  const rows = buildPersonalSelectionRows({
    masterItems: [{ item: '家賃', category: '固定費', description: '家賃・ローン' }, { item: '外食', category: '変動費' }]
  });
  assert.deepEqual(rows.map(r => [r.item, r.checked, r.budget, r.orphan]), [['家賃', true, 0, false], ['外食', true, 0, false]]);
  assert.equal(rows[0].description, '家賃・ローン');
});

test('buildPersonalSelectionRows: 本人の予算がある項目だけ「使う」。グループにない項目は後ろに付ける', () => {
  const rows = buildPersonalSelectionRows({
    masterItems: [{ item: '家賃', category: '固定費' }, { item: '外食', category: '変動費' }],
    personalRows: [{ expense_item: '外食', budget: 20000 }, { expense_item: '旧項目', budget: 500 }]
  });
  assert.deepEqual(
    rows.map(r => [r.item, r.checked, r.budget, r.orphan, r.display_order]),
    [['家賃', false, 0, false, 1], ['外食', true, 20000, false, 2], ['旧項目', true, 500, true, 3]]
  );
});

test('parsePersonalSelection: チェックされた項目だけを返し、許可されていない項目は無視する', () => {
  const rows = parsePersonalSelection({
    0: { use: 'on', expense_item: '家賃', budget: '80,000' },
    1: { expense_item: '外食', budget: '10000' },
    2: { use: 'on', expense_item: '勝手な項目', budget: '1' },
    3: { use: 'on', expense_item: '日用品' }
  }, { allowedNames: new Set(['家賃', '外食', '日用品']) });
  assert.deepEqual(rows, [
    { display_order: 1, expense_item: '家賃', budget: 80000 },
    { display_order: 2, expense_item: '日用品', budget: 0 }
  ]);
});

test('diffMasterItems: 名前の変更・追加・削除を見分ける', () => {
  const rowsInput = [
    { item: '住居費', original: '家賃' },
    { item: '外食', original: '外食' },
    { item: '日用品' }
  ];
  const items = normalizeMasterItems(rowsInput);
  const changes = diffMasterItems({ previousNames: ['家賃', '外食', '交際費'], rowsInput, items });
  assert.deepEqual(changes, {
    renamed: [{ from: '家賃', to: '住居費' }],
    removed: ['交際費'],
    added: ['日用品']
  });
});

test('diffMasterItems: 変更後の名前が既存の項目と同じなら名前の変更として扱わない', () => {
  const rowsInput = [{ item: '外食', original: '家賃' }];
  const items = normalizeMasterItems(rowsInput);
  const changes = diffMasterItems({ previousNames: ['家賃', '外食'], rowsInput, items });
  assert.deepEqual(changes, { renamed: [], removed: ['家賃'], added: [] });
});

test('normalizeTemplateInput と toTemplateOptions: 支出・収入・控除を持つ', () => {
  const input = normalizeTemplateInput({
    name: ' シンプル3分類 ', use_categories: 'on', published: 'on', display_order: '5',
    items: [{ category: '固定費', item: '家賃' }],
    incomeItems: [{ item: '給与', description: '総支給' }, { item: '' }],
    deduItems: { 0: { item: '所得税' } }
  });
  assert.equal(input.name, 'シンプル3分類');
  assert.equal(input.use_categories, true);
  assert.equal(input.published, true);
  assert.equal(input.display_order, 5);
  assert.deepEqual(input.income_items.map(r => [r.item, r.description]), [['給与', '総支給']]);
  assert.deepEqual(input.deduction_items.map(r => r.item), ['所得税']);
  assert.equal(normalizeTemplateInput({ name: 'x', items: [] }).published, false);

  const builtin = toTemplateOptions([])[0];
  assert.equal(builtin.id, 'builtin-sample');
  assert.ok(builtin.income_items.some(r => r.item === '給与'));
  assert.ok(builtin.deduction_items.some(r => r.item === '住民税'));
  assert.ok(builtin.saving_items.some(r => r.item === '積立投資'));
  assert.deepEqual(normalizeTemplateInput({ name: 'x', savingItems: [{ item: '貯金' }] }).saving_items.map(r => r.item), ['貯金']);
  const options = toTemplateOptions([{ _id: 'abc', name: 'A', use_categories: false, items: [{ item: '食費' }] }]);
  assert.deepEqual(options, [{ id: 'abc', name: 'A', description: '', use_categories: false, items: [{ category: '', item: '食費', description: '' }], income_items: [], deduction_items: [], saving_items: [] }]);
});

test('buildMasterFromLegacy: これまでの収入・控除項目も読み込む', () => {
  const master = buildMasterFromLegacy({
    budgetRows: [{ expense_item: '家賃' }],
    itemRows: [
      { la_cf: '控除項目', item: '住民税', display_order: 2 },
      { la_cf: '収入項目', item: '給与', display_order: 1 },
      { la_cf: '控除項目', item: '所得税', display_order: 1 },
      { la_cf: '貯蓄項目', item: '積立', display_order: 1 }
    ]
  });
  assert.deepEqual(master.income_items.map(r => r.item), ['給与']);
  assert.deepEqual(master.deduction_items.map(r => r.item), ['所得税', '住民税']);
});

test('parsePersonalSelection: 運用中の年度はチェックに関係なく今の項目の予算額だけ受け付ける', () => {
  const rows = parsePersonalSelection([
    { item: '給与', budget: '300000' },
    { item: '新しい収入', budget: '1' }
  ], { allowedNames: new Set(['給与']), keyField: 'item', requireCheck: false });
  assert.deepEqual(rows, [{ display_order: 1, item: '給与', budget: 300000 }]);
});

const masterSample = {
  use_categories: true,
  items: [{ category: '固定費', item: '家賃', description: '家賃・ローン' }, { category: '変動費', item: '外食', description: '' }],
  income_items: [{ item: '給与', description: '' }],
  deduction_items: [{ item: '所得税', description: '' }],
  saving_items: [{ item: '積立投資', description: '' }]
};
const renderItemsPage = (data) => ejs.renderFile(path.join(views, 'finance', 'budgetExpenseItems.ejs'), {
  layout: () => {},
  year: '2027',
  groupName: '我が家',
  master: { ...masterSample, source: 'saved', saved: true },
  mode: 'edit',
  lock: { locked: false },
  currentSaved: true,
  previousMaster: null,
  templateOptions: toTemplateOptions([]),
  suggestedCategories: ['固定費', '変動費'],
  ...data
});

test('予算項目の設定画面: 新規・次年度は「前年度から引き継ぐ」か「テンプレート」を選ぶ', async () => {
  const $ = cheerio.load(await renderItemsPage({
    mode: 'choose',
    master: { saved: false, source: 'empty', use_categories: false, items: [], income_items: [], deduction_items: [], saving_items: [] },
    previousMaster: { ...masterSample, year: '2026' }
  }));
  assert.equal($('form#expenseItemsForm').length, 0);
  assert.equal($('a[href="/finance/budget/expense-items?year=2027&start=previous"]').length, 1);
  assert.match($('.budget-start-card').first().text(), /2026年度の項目/);
  assert.equal($('input[name="start"]').val(), 'template');
  assert.equal($('input[name="template"]').first().val(), 'builtin-sample');

  const noPrevious = cheerio.load(await renderItemsPage({ mode: 'choose', master: { items: [], income_items: [], deduction_items: [], saving_items: [] } }));
  assert.match(noPrevious('.budget-start-card').first().text(), /選べません/);
});

test('予算項目の設定画面: 編集では支出・収入・控除・貯蓄の4つの表を出す', async () => {
  const $ = cheerio.load(await renderItemsPage());
  assert.equal($('form#expenseItemsForm').attr('action'), '/finance/budget/expense-items');
  assert.deepEqual($('[data-bm-section]').map((_, el) => $(el).attr('data-bm-section')).get(), ['expense', 'income', 'deduction', 'saving']);
  assert.equal($('input[name="savingItems[0][item]"]').val(), '積立投資');
  assert.equal($('input[name="confirm_operating"]').length, 0);
  assert.equal($('input[name="items[0][original]"]').val(), '家賃');
  assert.equal($('input[name="incomeItems[0][item]"]').val(), '給与');
  assert.equal($('input[name="deduItems[0][item]"]').val(), '所得税');
  assert.equal($('input[name="incomeItems[0][category]"]').length, 0);
  assert.ok($('[data-bm-use-categories]').is(':checked'));
});

test('予算項目の設定画面: 運用中の年度は閲覧のみ。次年度の設定と、年度途中の修正への入口を出す', async () => {
  const $ = cheerio.load(await renderItemsPage({ mode: 'locked', lock: { locked: true } }));
  assert.equal($('form#expenseItemsForm').length, 0);
  assert.equal($('input').length, 0);
  assert.match($('.alert-secondary').text(), /運用中/);
  assert.equal($('a[href="/finance/budget/expense-items?year=2028"]').length, 1);
  assert.equal($('a[href="/finance/budget/expense-items?year=2027&operate=1"]').length, 1);
  assert.match($('.budget-locked-list').first().text(), /家賃/);
  assert.match($('.budget-locked-list').last().text(), /積立投資/);
});

test('予算項目の設定画面: 年度途中の修正は注意と確認チェックを出し、選び直しはできない', async () => {
  const $ = cheerio.load(await renderItemsPage({ mode: 'operate', lock: { locked: true } }));
  assert.match($('.alert-danger').text(), /年度途中の修正/);
  assert.match($('.alert-danger').text(), /削除できません/);
  const confirmBox = $('input[name="confirm_operating"]');
  assert.equal(confirmBox.length, 1);
  assert.notEqual(confirmBox.attr('required'), undefined);
  assert.equal($('a[href*="restart=1"]').length, 0);
  assert.equal($('input[name="items[0][original]"]').val(), '家賃');
  assert.equal($('input[name="savingItems[0][original]"]').val(), '積立投資');
  assert.match($('button[type="submit"]').text(), /年度途中の修正を保存/);
});

test('予算項目の設定画面: 設定済みの年度をテンプレートで置き換えるときは注意を出す', async () => {
  const $ = cheerio.load(await renderItemsPage({ master: { ...masterSample, source: 'template', template_name: 'X', saved: false } }));
  assert.match($('.alert-danger').text(), /置き換わり/);
  assert.equal($('input[name="template_name"]').val(), 'X');
});

test('支出項目の編集表: 上位カテゴリーを使わない場合は支出のカテゴリー列を隠す', async () => {
  const html = await ejs.renderFile(path.join(views, 'partials', 'budgetMasterEditor.ejs'), {
    expenseItems: [{ item: '家賃' }], incomeItems: [], deductionItems: [], useCategories: false, suggestedCategories: []
  });
  const $ = cheerio.load(html);
  assert.ok($('[data-bm-section="expense"]').hasClass('is-flat'));
  assert.equal($('[data-bm-template-select]').length, 0);
  assert.equal($('[data-bm-original]').length, 0);
});

const renderPersonal = (data) => ejs.renderFile(path.join(views, 'finance', 'budget.ejs'), {
  layout: () => {},
  groupId: 'g1', year: '2026', userId: 'u1', targetUserName: '花子',
  useCategories: true, locked: false,
  budgetItems: [], incomeItems: [], deduItems: [], savingItems: [],
  ...data
});

test('個人の予算画面: 支出はカテゴリーごとに見出しを出し、使わない項目の予算額は入力できない', async () => {
  const $ = cheerio.load(await renderPersonal({
    budgetItems: buildPersonalSelectionRows({
      masterItems: [
        { item: '家賃', category: '固定費', description: '家賃・ローン' },
        { item: '通信費', category: '固定費' },
        { item: '外食', category: '変動費' }
      ],
      personalRows: [{ expense_item: '家賃', budget: 80000 }, { expense_item: '旧項目', budget: 100 }]
    }),
    incomeItems: buildPersonalSelectionRows({ masterItems: [{ item: '給与' }, { item: '賞与' }], personalRows: [{ item: '給与', budget: 300000 }], keyField: 'item' })
  }));
  assert.deepEqual($('.select-category-row').map((_, el) => $(el).text().trim()).get(), ['固定費', '変動費', 'グループの項目にないもの']);
  assert.ok($('input[name="items[0][use]"]').is(':checked'));
  assert.equal($('input[name="items[0][expense_item]"]').val(), '家賃');
  assert.equal($('input[name="items[0][budget]"]').val(), '80000');
  assert.notEqual($('input[name="items[1][budget]"]').attr('disabled'), undefined);
  assert.equal($('input[name="incomeItems[0][item]"]').val(), '給与');
  assert.ok($('input[name="incomeItems[0][use]"]').is(':checked'));
  assert.ok(!$('input[name="incomeItems[1][use]"]').is(':checked'));
  assert.match($('body').text(), /この年度の控除項目がまだありません/);
});

test('個人の予算画面: 運用中の年度はチェックボックスを出さず、予算額だけ変えられる', async () => {
  const $ = cheerio.load(await renderPersonal({
    locked: true,
    budgetItems: [{ item: '家賃', category: '固定費', checked: true, budget: 80000 }],
    incomeItems: [{ item: '給与', checked: true, budget: 300000 }]
  }));
  assert.equal($('[data-select-use]').length, 0);
  assert.equal($('[data-toggle-all]').length, 0);
  assert.equal($('input[name="items[0][budget]"]').attr('disabled'), undefined);
  assert.equal($('input[name="incomeItems[0][item]"]').val(), '給与');
  assert.match($('.alert-secondary').text(), /予算額だけ変更できます/);
});

test('管理画面: テンプレート一覧と編集画面を表示できる', async () => {
  const listHtml = await ejs.renderFile(path.join(views, 'admin', 'budgetTemplates.ejs'), {
    layout: () => {},
    sample: BUILTIN_SAMPLE_TEMPLATE,
    templates: [{ _id: 't1', name: 'シンプル', description: '説明', use_categories: true, display_order: 1, published: false, items: [{ item: '家賃', category: '固定費' }, { item: '外食', category: '変動費' }], income_items: [{ item: '給与' }] }]
  });
  const $list = cheerio.load(listHtml);
  assert.equal($list('tbody tr').length, 1);
  assert.match($list('tbody tr').text(), /固定費・変動費/);
  assert.match($list('tbody tr').text(), /2 \/ 1 \/ 0 \/ 0/);
  assert.match($list('tbody tr').text(), /非公開/);

  const formHtml = await ejs.renderFile(path.join(views, 'admin', 'budgetTemplateForm.ejs'), {
    layout: () => {},
    isNew: false, errorMessage: '',
    template: { _id: 't1', name: 'シンプル', use_categories: true, published: true, display_order: 1, ...BUILTIN_SAMPLE_TEMPLATE },
    suggestedCategories: []
  });
  const $form = cheerio.load(formHtml);
  assert.equal($form('#budgetTemplateForm').attr('action'), '/admin/budget-templates/t1?_method=PUT');
  assert.equal($form('[data-bm-section="expense"] [data-bm-row]').length, 17);
  assert.equal($form('[data-bm-section="income"] [data-bm-row]').length, 5);
  assert.equal($form('[data-bm-section="deduction"] [data-bm-row]').length, 6);
  assert.equal($form('[data-bm-section="saving"] [data-bm-row]').length, 5);
});
