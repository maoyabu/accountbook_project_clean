const express = require('express');
const { categoryFields, validDate } = require('../Utils/financeCompactState');
const { createFinanceEntryService } = require('../Utils/financeEntryService');
module.exports = function createCompactRouter(deps) {
  const { isLoggedIn, getFinanceEditableGroupsForUser, buildFinanceFormOptions, getGroupFiscalStartMonth,
    resolveFiscalYearForValue, buildDuplicateQuery, sanitizeReturnPath, logAction } = deps;
  const Finance = deps.Finance || require('../models/finance');
  const FinanceUser = deps.FinanceUser || require('../models/users');
  const PaymentItem = deps.PaymentItem || require('../models/paymentItems');
  const router = express.Router();
  const idOf = value => String(value?._id || value || '');
  const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
  const service = deps.entryService || createFinanceEntryService({ ...deps, Finance, PaymentItem });
  const context = (req, ...args) => service.context(req.user, ...args);
  const editable = (req, id) => service.editable(req.user, id);
  function sendError(res, err) { return res.status(err.status || 500).json({ ok: false, message: err.status ? err.message : '処理に失敗しました。入力内容を保持したまま再度お試しください' }); }
  router.post('/budget/entry-mode', isLoggedIn, wrap(async (req, res) => {
    const mode = req.body.financeEntryMode;
    if (!['step', 'list'].includes(mode)) return res.status(400).send('入力方式を選択してください');
    await FinanceUser.findByIdAndUpdate(req.user._id, { financeEntryMode: mode });
    req.flash('success', `新規登録を「${mode === 'list' ? '一覧方式' : 'ステップ方式'}」に変更しました`);
    res.redirect('/finance/budget');
  }));
  router.post('/budget/tag-input-settings', isLoggedIn, wrap(async (req, res) => {
    const preference = req.body.tag_input;
    if (!['enabled', 'disabled'].includes(preference)) return res.status(400).send('入力時のタグ登録を選択してください');
    await FinanceUser.findByIdAndUpdate(req.user._id, { financeTagInputEnabled: preference === 'enabled' });
    req.flash('success', `入力時のタグ登録を「${preference === 'enabled' ? 'する' : 'しない'}」に更新しました`);
    res.redirect('/finance/budget');
  }));
  router.get('/entry-step', isLoggedIn, (req, res) => {
    const query = new URLSearchParams();
    for (const key of ['from', 'modal', 'returnTo']) if (typeof req.query[key] === 'string') query.set(key, req.query[key]);
    res.redirect(`/finance/entry${query.size ? `?${query}` : ''}`);
  });
  async function renderNew(req, res, conversation = false) {
    const groupId = idOf(req.session.activeGroupId);
    if (!groupId) return res.redirect('/group_list');
    const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(new Date());
    const values = { groupId, userId: idOf(req.user), date: today, cf: '', category: '', sub_tag: '', content: '', amount: '', payment_type: '' };
    let continuing = false;
    if (req.query.from) {
      const source = await editable(req, req.query.from);
      Object.assign(values, { date: source.date.toISOString().slice(0, 10), cf: source.cf, category: source[categoryFields[source.cf]] || '', payment_type: source.payment_type || '' });
      continuing = true;
    }
    const options = await context(req, groupId, values.userId, values.date);
    if (!(options.categories[values.cf] || []).includes(values.category)) values.category = '';
    if (!options.payments.includes(values.payment_type)) values.payment_type = '';
    res.render('finance/compact', { compactData: { mode: 'new', conversation, entryMode: !conversation && req.user.financeEntryMode === 'list' ? 'list' : 'step', values, options, continuing, reviewing: continuing, tagEnabled: req.user.financeTagRegistrationEnabled === true && req.user.financeTagInputEnabled === true, returnTo: sanitizeReturnPath(req.query.returnTo, '/finance/list') }, embedded: req.query.modal === '1' });
  }
  router.get('/entry', isLoggedIn, wrap((req, res) => renderNew(req, res)));
  router.get('/entry-conversation', isLoggedIn, wrap((req, res) => renderNew(req, res, true)));
  router.get('/entry-step/options', isLoggedIn, async (req, res) => {
    try {
      if (!validDate(req.query.date)) return res.status(400).json({ ok: false, message: '有効な日付を入力してください' });
      const groupId = idOf(req.query.groupId), userId = idOf(req.query.userId);
      res.json({ ok: true, options: await context(req, groupId, userId, req.query.date, null, true) });
    } catch (err) { sendError(res, err); }
  });
  router.get('/:id/compact', isLoggedIn, wrap(async (req, res) => {
    const finance = await editable(req, req.params.id);
    const values = { groupId: idOf(finance.group), userId: idOf(finance.user), date: finance.date.toISOString().slice(0, 10), cf: finance.cf,
      category: finance[categoryFields[finance.cf]] || '', sub_tag: finance.sub_tag || '', content: finance.content || '', amount: finance.amount, payment_type: finance.payment_type || '' };
    const options = await context(req, values.groupId, values.userId, values.date, finance.toObject(), true);
    if (options.userId !== values.userId) { values.userId = options.userId; values.payment_type = ''; }
    res.render('finance/compact', { compactData: { mode: 'edit', entryMode: req.user.financeEntryMode === 'list' ? 'list' : 'step', id: idOf(finance), values, options, tagEnabled: req.user.financeTagRegistrationEnabled === true && req.user.financeTagInputEnabled === true,
      returnTo: sanitizeReturnPath(req.query.returnTo, '/finance/list') }, embedded: req.query.modal === '1' });
  }));
  // Previously opened forms and conversation input now confirm in the same compact screen.
  async function reviewForm(req, res) {
    const original = req.params.id ? await editable(req, req.params.id) : null;
    const form = req.body.finance || {};
    const groupId = original ? idOf(form.group || original.group) : idOf(req.session.activeGroupId);
    if (!groupId) return res.redirect('/group_list');
    const date = validDate(form.date) ? form.date : new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(new Date());
    const userId = original ? idOf(form.user || original.user) : idOf(req.user);
    const options = await context(req, groupId, userId, date, original?.toObject(), true);
    const values = { groupId, userId: options.userId, date, cf: form.cf || '',
      category: Object.hasOwn(categoryFields, form.cf) ? form[categoryFields[form.cf]] || '' : '',
      sub_tag: typeof form.sub_tag === 'string' ? form.sub_tag : '', content: typeof form.content === 'string' ? form.content : '',
      amount: typeof form.amount === 'string' || typeof form.amount === 'number' ? form.amount : '', payment_type: typeof form.payment_type === 'string' ? form.payment_type : '' };
    res.render('finance/compact', { compactData: { mode: original ? 'edit' : 'new', id: original ? idOf(original) : undefined,
      values, options, entryMode: req.user.financeEntryMode === 'list' ? 'list' : 'step', reviewing: true, continueConversation: req.body.nextAction === 'conversation', tagEnabled: req.user.financeTagRegistrationEnabled === true && req.user.financeTagInputEnabled === true,
      returnTo: sanitizeReturnPath(req.body.returnTo, '/finance/list') }, embedded: req.body.financeEditModal === '1' });
  }
  router.post('/entry', isLoggedIn, wrap(reviewForm));
  router.put('/:id', isLoggedIn, wrap(reviewForm));
  async function save(req, res) {
    try {
      const original = req.params.id ? await editable(req, req.params.id) : null;
      const values = { ...(req.body.values || {}) };
      if (!original) { values.groupId = idOf(req.session.activeGroupId); values.userId = idOf(req.user); }
      const { status, body } = await service.save({ req, values, original, copy: Boolean(original) && req.body.copy === true, confirmDuplicate: Boolean(req.body.confirmDuplicate) });
      if (!body.ok) return res.status(status).json(body);
      res.json({ ...body, continueUrl: `/finance/entry?from=${encodeURIComponent(body.id)}` });
    } catch (err) { sendError(res, err); }
  }
  router.post('/entry-step', isLoggedIn, save);
  router.post('/:id/compact', isLoggedIn, save);
  return router;
};
