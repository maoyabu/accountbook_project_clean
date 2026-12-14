// 家計簿の新規登録・修正の共通処理（Web のステップ方式・会話形式と iOS 向け API で同じものを使う）
// 選択肢の作り方は routes/finance.js にある関数に依存するので、finance.js が読み込まれたときに登録する。
const mongoose = require('mongoose');
const { categoryFields, cleanOptions, validDate, validateValues, payloadFromValues } = require('./financeCompactState');

const idOf = value => String(value?._id || value || '');
const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });
const todayInTokyo = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(new Date());
const tagEnabledFor = user => user?.financeTagRegistrationEnabled === true && user?.financeTagInputEnabled === true;
const DUPLICATE_MESSAGE = '同じ内容の入力があります。この内容で保存しますか？';

function createFinanceEntryService(deps) {
  const { getFinanceEditableGroupsForUser, buildFinanceFormOptions, getGroupFiscalStartMonth,
    resolveFiscalYearForValue, buildDuplicateQuery, logAction } = deps;
  const Finance = deps.Finance || require('../models/finance');
  const PaymentItem = deps.PaymentItem || require('../models/paymentItems');

  // 入力画面の選択肢。グループを使えないときは 403、使用者がグループにいないときは 400 を投げる
  async function context(actorUser, groupId, userId, date, preserve = null, allowFallback = false) {
    const actor = await getFinanceEditableGroupsForUser(actorUser._id);
    if (!actor.availableGroupIds.has(groupId)) throw httpError(403, 'このグループを利用できません', 'forbidden_group');
    const fiscalStart = await getGroupFiscalStartMonth(groupId);
    const options = await buildFinanceFormOptions({ groupId, userId, year: resolveFiscalYearForValue(date, fiscalStart), preserveValues: preserve });
    // Do not retain a previous user from outside the selected group.
    const users = options.allUsers.filter(user => Array.isArray(user.groups) ? user.groups.some(group => idOf(group) === groupId) : true);
    if (allowFallback && !users.some(user => idOf(user) === userId)) userId = idOf(users.find(user => idOf(user) === idOf(actorUser)) || users[0]);
    if (!users.some(user => idOf(user) === userId)) throw httpError(400, 'このグループの使用者を選んでください', 'invalid_user');
    const payments = await PaymentItem.find({ group: groupId, user: userId }).sort({ display_order: 1, paymentItem: 1 });
    return {
      userId,
      groups: actor.availableGroups.map(group => ({ id: idOf(group), name: group.group_name })),
      users: users.map(user => ({ id: idOf(user), name: user.displayname || user.username })),
      categories: { 支出: cleanOptions(options.ex_cfs), 収入: cleanOptions(options.in_items), 控除: cleanOptions(options.dedu_cfs), 貯蓄: cleanOptions(options.saving_cfs) },
      payments: cleanOptions(payments.map(item => item.paymentItem)), commonTags: options.common_tags || []
    };
  }

  // 編集してよい明細を返す。だめなら 400／403 を投げる
  async function editable(actorUser, id) {
    if (!mongoose.Types.ObjectId.isValid(id)) throw httpError(400, '無効な明細IDです', 'invalid_id');
    const finance = await Finance.findById(id);
    const actor = await getFinanceEditableGroupsForUser(actorUser._id);
    if (!finance || !actor.availableGroupIds.has(idOf(finance.group))) throw httpError(403, 'この明細を編集できません', 'forbidden');
    return finance;
  }

  // 保存。結果は { status, body }。original があれば修正（copy なら複製）、なければ新規登録
  async function save({ req, values: rawValues, original = null, copy = false, confirmDuplicate = false }) {
    const actorUser = req.user;
    const values = { ...(rawValues || {}) };
    if (!validDate(values.date)) return { status: 400, body: { ok: false, errors: { date: '有効な年月日を入力してください' } } };
    const sameContext = original && idOf(original.group) === values.groupId && idOf(original.user) === values.userId;
    const options = await context(actorUser, values.groupId, values.userId, values.date, sameContext ? original.toObject() : null);
    const errors = validateValues(values, options);
    if (Object.keys(errors).length) return { status: 400, body: { ok: false, errors } };
    const payload = { ...payloadFromValues(values, tagEnabledFor(actorUser)), user: values.userId, group: values.groupId };
    const duplicateQuery = buildDuplicateQuery(payload);
    if (original && !copy) duplicateQuery._id = { $ne: original._id };
    if (!confirmDuplicate && await Finance.findOne(duplicateQuery)) {
      return { status: 409, body: { ok: false, duplicate: true, message: DUPLICATE_MESSAGE } };
    }
    let saved;
    if (original && !copy) {
      Object.assign(original, payload, { update_date: new Date() });
      saved = await original.save();
    } else {
      saved = await new Finance({ ...payload, entry_date: new Date(), update_date: new Date(), tags: [], memo: copy ? original.memo || '' : '' }).save();
    }
    await logAction({ req, action: original ? (copy ? '複製' : '更新') : '登録', target: '家計簿' });
    return { status: 200, body: { ok: true, id: idOf(saved) }, saved };
  }

  return { context, editable, save };
}

let registered = null;
function registerFinanceEntryService(deps) {
  registered = createFinanceEntryService(deps);
  return registered;
}
// API から使うとき。finance.js がまだ読み込まれていなければ読み込んで登録させる
function getFinanceEntryService() {
  if (!registered) require('../routes/finance');
  if (!registered) throw new Error('finance entry service is not registered');
  return registered;
}

module.exports = {
  createFinanceEntryService, registerFinanceEntryService, getFinanceEntryService,
  categoryFields, validDate, todayInTokyo, tagEnabledFor, idOf, DUPLICATE_MESSAGE
};
