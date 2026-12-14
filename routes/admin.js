require('dotenv').config();
const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
// const Finance = require('../models/finance');
const Info = require('../models/info');
const Group = require('../models/groups');
const FinanceUser = require('../models/users');
const Log = require('../models/log');
const ServerLog = require('../models/serverLog');
const {
  LOG_TABS, parseLogFilters, resolveActiveTab, buildLoginQuery, buildPageQuery, buildActionQuery,
  buildJobsMatch, buildHistoryQuery, isFiltered, toQueryString, hiddenFieldsExcept
} = require('../Utils/logFilters');
const {
  MIN_RETENTION_DAYS, MAX_RETENTION_DAYS, parseRetentionDays,
  getPageLogRetentionDays, setPageLogRetentionDays, deleteExpiredPageLogs
} = require('../Utils/pageLogRetention');
const { scheduleCron } = require('../Utils/cronSchedule');
const Inquiry = require('../models/inquiry');
const BudgetTemplate = require('../models/budgetTemplate');
const {
  BUILTIN_SAMPLE_TEMPLATE,
  SUGGESTED_CATEGORIES,
  normalizeTemplateInput
} = require('../Utils/budgetMaster');
const Qa = require('../models/qa'); 
const Planner = require('../models/planner');
const MessageSetting = require('../models/messageSetting');
const MessageStatus = require('../models/messageStatus');
const MessageAccessToken = require('../models/messageAccessToken');
const MessageAliveToken = require('../models/messageAliveToken');
const crypto = require('crypto');

const { isAdmin, logAction } = require('../middleware');
const { toDateOrNull, deliverInfoMail } = require('../Utils/infoDelivery');
const { getTokyoDateParts } = require('../Utils/financeDailySummary');
const fs = require('fs');
const path = require('path');
// const nodemailer = require('nodemailer');
const { sendMail } = require('../Utils/mailer');
const OcrLog = require('../models/ocrs');
const dictentry = require('../models/dictentry'); // 作成したモデル
const dictPath = path.join(__dirname, '../Utils/categoryDictionary.json');

const parseMailDelivery = (value, defaultValue = true) => {
  if (value === undefined) return defaultValue;
  const values = Array.isArray(value) ? value : [value];
  if (values.some(v => v === 'on' || v === 'true' || v === true)) return true;
  if (values.some(v => v === 'false' || v === 'off' || v === false)) return false;
  return defaultValue;
};

const ex_cfs = [
  '副食物費','主食費1','主食費2','調味料','光熱費','住宅・家具費',
  '衣服費','教育費','交際費','教養費','娯楽費','保険・衛生費',
  '職業費','特別費','公共費','車関連費','通信費','外税'
];

//管理画面トップの表示（管理者のみ）
const ADMIN_COMMON_MENUS = [
  { href: '/admin/users', icon: 'fa-user-shield', title: 'ユーザー管理', description: 'ユーザー情報・利用サービス・メール設定の管理' },
  { href: '/admin/groups', icon: 'fa-users-gear', title: 'グループ管理', description: 'グループの編集・削除' },
  { href: 'https://www.7daysplan.jp/admin/common/data', icon: 'fa-database', title: 'データ管理', description: '7 DAYS PLAN のデータ管理画面を開く', external: true, tone: 'yellow' }
];
const ADMIN_MENUS = [
  { href: '/admin/info', icon: 'fa-bullhorn', title: 'お知らせ管理', description: 'お知らせの追加・編集・削除' },
  { href: '/admin/message', icon: 'fa-envelope-open-text', title: 'Message管理', description: 'Message設定とAlive確認状況の管理' },
  { href: '/admin/planner', icon: 'fa-calendar-check', title: 'Planner管理', description: 'Plannerの登録内容を確認' },
  { href: '/admin/inquiries', icon: 'fa-comments', title: 'お問合せ', description: 'お問合せの確認と返信' },
  { href: '/admin/qa', icon: 'fa-circle-question', title: 'Q&A管理', description: 'よくある質問の登録・編集' },
  { href: '/admin/logs', icon: 'fa-wave-square', title: 'ログ管理', description: '利用ログ・アクセス解析・サーバー動作ログ' },
  { href: '/admin/budget-templates', icon: 'fa-clipboard-list', title: '家計簿テンプレート', description: '予算設定で選べる支出項目のテンプレート' },
  { href: '/admin/ocrs', icon: 'fa-receipt', title: 'OCR結果のログ', description: 'レシート読み取り結果の確認' },
  { href: '/admin/dictionary', icon: 'fa-book', title: 'AI辞書の編集', description: 'カテゴリ分類用の辞書を編集' }
];

const startOfTokyoToday = (now = new Date()) => {
  const { year, month, day } = getTokyoDateParts(now);
  const pad = n => String(n).padStart(2, '0');
  return new Date(`${year}-${pad(month)}-${pad(day)}T00:00:00+09:00`);
};

router.get('/', isAdmin, async (req, res) => {
  const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const [userCount, groupCount, openInquiryCount, todayAccessUsers, problemJobCount] = await Promise.all([
    FinanceUser.countDocuments({}),
    Group.countDocuments({}),
    Inquiry.countDocuments({ status: 'open', closed: { $ne: true } }),
    Log.distinct('userId', { type: 'page', timestamp: { $gte: startOfTokyoToday() } }),
    ServerLog.countDocuments({ status: { $in: ['failure', 'warning'] }, timestamp: { $gte: since24h } })
  ]);

  res.render('admin/top', {
    commonMenus: ADMIN_COMMON_MENUS,
    menus: ADMIN_MENUS,
    stats: [
      { icon: 'fa-users', value: userCount, label: '登録ユーザー数', href: '/admin/users' },
      { icon: 'fa-users-gear', value: groupCount, label: 'グループ数', href: '/admin/groups' },
      { icon: 'fa-comments', value: openInquiryCount, label: '未対応のお問合せ', href: '/admin/inquiries', alert: openInquiryCount > 0 },
      { icon: 'fa-chart-line', value: todayAccessUsers.filter(Boolean).length, label: '本日のアクセスユーザー', href: '/admin/logs' }
    ],
    systemStatus: problemJobCount > 0
      ? { ok: false, text: '要確認', detail: `直近24時間のエラー ${problemJobCount}件`, href: '/admin/logs?tab=history&history_status=problem' }
      : { ok: true, text: '稼働中', detail: 'システム状態', href: '/admin/logs?tab=jobs' }
  });
});

// お知らせの一覧表示
// 家計簿の支出項目テンプレート
const renderBudgetTemplateForm = (res, { template, isNew, errorMessage = '' }) => res.render('admin/budgetTemplateForm', {
  template,
  isNew,
  errorMessage,
  suggestedCategories: SUGGESTED_CATEGORIES
});

router.get('/budget-templates', isAdmin, async (req, res) => {
  const templates = await BudgetTemplate.find({}).sort({ display_order: 1, createdAt: 1 }).lean();
  res.render('admin/budgetTemplates', { templates, sample: BUILTIN_SAMPLE_TEMPLATE });
});

router.get('/budget-templates/new', isAdmin, (req, res) => {
  const fromSample = req.query.sample === '1';
  renderBudgetTemplateForm(res, {
    isNew: true,
    template: fromSample
      ? { ...BUILTIN_SAMPLE_TEMPLATE, name: BUILTIN_SAMPLE_TEMPLATE.name.replace('（サンプル）', ''), display_order: 100, published: true }
      : { name: '', description: '', use_categories: true, items: [], income_items: [], deduction_items: [], saving_items: [], display_order: 100, published: true }
  });
});

router.post('/budget-templates', isAdmin, async (req, res) => {
  const input = normalizeTemplateInput(req.body);
  if (!input.name || input.items.length === 0) {
    return renderBudgetTemplateForm(res, { isNew: true, template: input, errorMessage: 'テンプレート名と支出項目を1つ以上入力してください' });
  }
  await BudgetTemplate.create({ ...input, updatedBy: req.user._id });
  await logAction({ req, action: '作成', target: `家計簿テンプレート: ${input.name}` });
  req.flash('success', `テンプレート「${input.name}」を登録しました`);
  res.redirect('/admin/budget-templates');
});

router.get('/budget-templates/:id/edit', isAdmin, async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.redirect('/admin/budget-templates');
  const template = await BudgetTemplate.findById(req.params.id).lean();
  if (!template) {
    req.flash('error', 'テンプレートが見つかりません');
    return res.redirect('/admin/budget-templates');
  }
  ['items', 'income_items', 'deduction_items', 'saving_items'].forEach((key) => {
    template[key] = [...(template[key] || [])].sort((a, b) => a.display_order - b.display_order);
  });
  renderBudgetTemplateForm(res, { isNew: false, template });
});

router.put('/budget-templates/:id', isAdmin, async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.redirect('/admin/budget-templates');
  const input = normalizeTemplateInput(req.body);
  if (!input.name || input.items.length === 0) {
    return renderBudgetTemplateForm(res, { isNew: false, template: { ...input, _id: req.params.id }, errorMessage: 'テンプレート名と支出項目を1つ以上入力してください' });
  }
  const updated = await BudgetTemplate.findByIdAndUpdate(req.params.id, { ...input, updatedBy: req.user._id });
  if (!updated) {
    req.flash('error', 'テンプレートが見つかりません');
    return res.redirect('/admin/budget-templates');
  }
  await logAction({ req, action: '更新', target: `家計簿テンプレート: ${input.name}` });
  req.flash('success', `テンプレート「${input.name}」を更新しました`);
  res.redirect('/admin/budget-templates');
});

router.post('/budget-templates/:id/duplicate', isAdmin, async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.redirect('/admin/budget-templates');
  const source = await BudgetTemplate.findById(req.params.id).lean();
  if (!source) {
    req.flash('error', 'テンプレートが見つかりません');
    return res.redirect('/admin/budget-templates');
  }
  const copy = await BudgetTemplate.create({
    name: `${source.name}（コピー）`.slice(0, 60),
    description: source.description,
    use_categories: source.use_categories,
    items: source.items,
    income_items: source.income_items || [],
    deduction_items: source.deduction_items || [],
    saving_items: source.saving_items || [],
    display_order: source.display_order,
    published: false,
    updatedBy: req.user._id
  });
  req.flash('success', 'テンプレートを複製しました（非公開で作成しています）');
  res.redirect(`/admin/budget-templates/${copy._id}/edit`);
});

router.post('/budget-templates/:id/delete', isAdmin, async (req, res) => {
  if (mongoose.Types.ObjectId.isValid(req.params.id)) {
    const removed = await BudgetTemplate.findByIdAndDelete(req.params.id);
    if (removed) {
      await logAction({ req, action: '削除', target: `家計簿テンプレート: ${removed.name}` });
      req.flash('success', `テンプレート「${removed.name}」を削除しました`);
    }
  }
  res.redirect('/admin/budget-templates');
});

router.get('/info', isAdmin, async (req, res) => {
  await Info.updateMany(
    { $or: [{ mail_delivery: { $exists: false } }, { mail_delivery: null }] },
    { $set: { mail_delivery: true } }
  );
  const infos = await Info.find().populate('target_group').sort({ from_date: -1 });
  res.render('admin/info', { infos });
});

// 新規お知らせ作成画面表示
router.get('/info/new', isAdmin, async (req, res) => {
  const groups = await Group.find({});
  res.render('admin/infoForm', { info: null, groups });
});

// 新規お知らせ登録処理
router.post('/info', isAdmin, async (req, res) => {
  const { info_title, info_content, app_url, guide_url, pub_target, mail_delivery, from_date, end_date } = req.body;
  const targetGroup = pub_target !== 'all' && mongoose.Types.ObjectId.isValid(pub_target) ? pub_target : null;
  const info = await Info.create({
    info_title,
    info_content,
    app_url,
    guide_url,
    pub_target,
    target_group: targetGroup,
    mail_delivery: parseMailDelivery(mail_delivery, true),
    mail_sent: false,
    from_date: toDateOrNull(from_date),
    end_date: toDateOrNull(end_date),
    entry_date: new Date()
  });

  let mailMessage = '';
  try {
    const result = await deliverInfoMail(info);
    if (result.sent) mailMessage = `（メール送信済み: ${result.recipients}件）`;
    if (result.reason === 'delivery_disabled') mailMessage = '（メール配信なし）';
    if (result.reason === 'no_recipients') mailMessage = '（メール送信対象者なし）';
  } catch (err) {
    console.error('お知らせメール送信エラー:', err);
    mailMessage = '（メール送信に失敗しました）';
  }

  await logAction({ req, action: '登録', target: 'お知らせ' });
  req.flash('success', `お知らせを登録しました${mailMessage}`);
  res.redirect('/admin/info');
});

// お知らせ編集画面の表示
router.get('/info/:id/edit', isAdmin, async (req, res) => {
  const info = await Info.findById(req.params.id);
  if (!info) {
    req.flash('error', 'お知らせが見つかりません');
    return res.redirect('/admin/info');
  }
  const groups = await Group.find({});
  res.render('admin/infoForm', { info, groups });
});

// 編集したお知らせの更新
// PUT: お知らせの更新
router.put('/info/:id', isAdmin, async (req, res) => {
  try {
    const { info_title, info_content, app_url, guide_url, pub_target, mail_delivery, from_date, end_date } = req.body;

    const updateData = {
      info_title,
      info_content,
      app_url,
      guide_url,
      pub_target,
      mail_delivery: parseMailDelivery(mail_delivery, true),
      from_date: toDateOrNull(from_date),
      end_date: toDateOrNull(end_date),
      update_date: new Date()
    };

    // もし pub_target がグループIDだった場合は target_group にも設定
    if (pub_target !== 'all' && mongoose.Types.ObjectId.isValid(pub_target)) {
      updateData.target_group = pub_target;
    } else {
      updateData.target_group = null;
    }

    const info = await Info.findByIdAndUpdate(req.params.id, updateData, { new: true });

    let mailMessage = '';
    try {
      const result = await deliverInfoMail(info);
      if (result.sent) mailMessage = `（メール送信済み: ${result.recipients}件）`;
      if (result.reason === 'delivery_disabled') mailMessage = '（メール配信なし）';
      if (result.reason === 'already_sent') mailMessage = '（メール送信済み）';
      if (result.reason === 'no_recipients') mailMessage = '（メール送信対象者なし）';
    } catch (err) {
      console.error('お知らせメール送信エラー:', err);
      mailMessage = '（メール送信に失敗しました）';
    }

    await logAction({ req, action: '更新', target: 'お知らせ' });
    req.flash('success', `お知らせを更新しました${mailMessage}`);
    res.redirect('/admin/info');
  } catch (err) {
    console.error('お知らせ更新エラー:', err);
    req.flash('error', '更新中にエラーが発生しました');
    res.redirect('/admin/info');
  }
});

// お知らせ削除処理
router.post('/info/:id/delete', isAdmin, async (req, res) => {
  await Info.findByIdAndDelete(req.params.id);
    await logAction({ req, action: '削除', target: 'お知らせ' });
  req.flash('success', 'お知らせを削除しました');
  res.redirect('/admin/info');
});

//ユーザー管理機能
// ユーザー一覧表示（検索機能付き）
router.get('/users', isAdmin, async (req, res) => {
  const { q } = req.query;
  const searchQuery = q
    ? {
        $or: [
          { username: new RegExp(q, 'i') },
          { displayname: new RegExp(q, 'i') },
          { email: new RegExp(q, 'i') }
        ]
      }
    : {};

    const users = await FinanceUser.find(searchQuery)
    .populate('groups') // ← 追加
    .sort({ update_date: -1 });
    res.render('admin/users', { users, query: q || '' });
});

// Message 管理一覧
router.get('/message', isAdmin, async (req, res) => {
  const q = (req.query.q || '').trim().toLowerCase();
  const settings = await MessageSetting.find({}).populate('user');

  const rows = [];
  for (const setting of settings) {
    const userName = setting.user?.displayname || setting.user?.username || '不明';
    const serviceStatus = setting.service_enabled ? 'ON' : 'OFF';
    const confirmDays = Number(setting.confirm_period_days || 30);

    const status = await MessageStatus.findOne({ user: setting.user?._id, group: setting.group });
    const lastAlive = status?.last_alive_at || setting.entry_date || setting.user?.entry_date || new Date();
    const today = new Date();
    const diffDays = Math.floor((new Date(today.toDateString()) - new Date(new Date(lastAlive).toDateString())) / (1000 * 60 * 60 * 24));

    let shareLabel = '非公開';
    let shareMembersLabel = '';
    if (setting.share_scope === 'all') {
      shareLabel = '全員';
      shareMembersLabel = '全員';
    } else if (setting.share_scope === 'selected') {
      shareLabel = '個別';
      const members = await FinanceUser.find({ _id: { $in: setting.shared_members || [] } });
      shareMembersLabel = members.map(m => m.displayname || m.username).join('<br>');
    }

    const shareDisplay = shareMembersLabel ? `${shareLabel}<br>${shareMembersLabel}` : shareLabel;

    rows.push({
      settingId: setting._id,
      userName,
      serviceStatus,
      shareDisplay,
      confirmDays,
      daysSinceAlive: diffDays,
      canWarn: diffDays >= confirmDays,
      canShare: setting.share_scope === 'all' || setting.share_scope === 'selected',
      isTestEnv: process.env.NODE_ENV !== 'production'
    });
  }

  const filtered = q
    ? rows.filter(row => {
        const haystack = [
          row.userName,
          row.serviceStatus,
          row.shareDisplay,
          String(row.confirmDays),
          String(row.daysSinceAlive)
        ].join(' ').toLowerCase();
        return haystack.includes(q);
      })
    : rows;

  res.render('admin/message', { rows: filtered, query: req.query.q || '' });
});

// 未確認テスト警告メール送信
router.post('/message/:id/warn-test', isAdmin, async (req, res) => {
  const setting = await MessageSetting.findById(req.params.id).populate('user');
  if (!setting || !setting.user) {
    req.flash('error', '対象が見つかりません');
    return res.redirect('/admin/message');
  }
  if (setting.user.isMail === false || !setting.user.email) {
    req.flash('error', '送信先メールがありません');
    return res.redirect('/admin/message');
  }

  const token = crypto.randomBytes(24).toString('hex');
  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + 7);
  await MessageAliveToken.create({
    user: setting.user._id,
    group: setting.group,
    token,
    expires_at: expiresAt
  });
  const baseUrl = process.env.NODE_ENV === 'production' && process.env.BASE_URL
    ? process.env.BASE_URL
    : 'http://localhost:3000';
  const aliveUrl = `${baseUrl}/message/alive/confirm/${token}`;
  const warnDays = Number(setting.final_notice_days || 7);

  await sendMail({
    to: setting.user.email,
    subject: '⚠️【All About me】未確認の日数が設定した期間を過ぎました。',
    templateName: 'messageWarning',
    templateData: {
      name: setting.user.displayname || setting.user.username,
      daysLeft: warnDays,
      url: aliveUrl
    }
  });

  req.flash('success', '警告メールを送信しました');
  res.redirect('/admin/message');
});

// 共有メンバー向けテストメール送信
router.post('/message/:id/share-test', isAdmin, async (req, res) => {
  const setting = await MessageSetting.findById(req.params.id).populate('user');
  if (!setting || !setting.user) {
    req.flash('error', '対象が見つかりません');
    return res.redirect('/admin/message');
  }

  let recipientUsers = [];
  if (setting.share_scope === 'all') {
    const group = await Group.findById(setting.group);
    recipientUsers = group?.members?.length
      ? await FinanceUser.find({ _id: { $in: group.members } })
      : [];
  } else if (setting.share_scope === 'selected') {
    recipientUsers = await FinanceUser.find({ _id: { $in: setting.shared_members || [] } });
  }

  const recipients = recipientUsers
    .map(user => user.email)
    .filter(Boolean);

  if (recipients.length === 0) {
    req.flash('error', '共有メンバーのメールがありません');
    return res.redirect('/admin/message');
  }

  const token = crypto.randomBytes(24).toString('hex');
  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + 30);
  await MessageAccessToken.create({
    user: setting.user._id,
    group: setting.group,
    token,
    expires_at: expiresAt
  });

  const baseUrl = process.env.NODE_ENV === 'production' && process.env.BASE_URL
    ? process.env.BASE_URL
    : 'http://localhost:3000';
  const url = `${baseUrl}/message/public/${token}`;

  await sendMail({
    to: recipients.join(','),
    subject: `【⚠️重要⚠️】${setting.user.displayname || setting.user.username}さんからのMessageを預かっています。`,
    templateName: 'messageFinal',
    templateData: {
      name: setting.user.displayname || setting.user.username,
      url
    }
  });

  if (setting.view_password) {
    await sendMail({
      to: recipients.join(','),
      subject: `【⚠️重要⚠️】${setting.user.displayname || setting.user.username}さんからのMessageを預かっています。`,
      templateName: 'messageFinalPassword',
      templateData: {
        name: setting.user.displayname || setting.user.username,
        password: setting.decryptViewPassword()
      }
    });
  }

  req.flash('success', '共有テストメールを送信しました');
  res.redirect('/admin/message');
});

// ユーザー詳細取得（モーダル表示用API）
router.get('/users/:id/json', isAdmin, async (req, res) => {
  try {
    const user = await FinanceUser.findById(req.params.id).populate('groups');
    if (!user) return res.status(404).json({ error: 'ユーザーが見つかりません' });
    res.json(user);
  } catch (err) {
    res.status(500).json({ error: '取得中にエラーが発生しました' });
  }
});

// ユーザー更新処理
router.put('/users/:id', isAdmin, async (req, res) => {
  const { displayname, email, memo, tags, isAdmin: adminFlag, isActive, isPlanner } = req.body;
  await FinanceUser.findByIdAndUpdate(req.params.id, {
    displayname,
    email,
    memo,
    tags,
    isAdmin: adminFlag === 'on',
    isActive: isActive === 'on',
    isMail: req.body.isMail === 'on',
    isPlanner: req.body.isPlanner === 'on',
        services: {
          allaboutme: req.body.services_allaboutme === 'true' || req.body.services_allaboutme === 'on',
          finance: req.body.services_finance === 'true' || req.body.services_finance === 'on',
          assets: req.body.services_assets === 'true' || req.body.services_assets === 'on',
          message: req.body.services_message === 'true' || req.body.services_message === 'on'
        },
    update_date: new Date()
  });
  req.flash('success', 'ユーザー情報を更新しました');
  res.redirect('/admin/users');
});

// ユーザー削除処理
router.post('/users/:id/delete', isAdmin, async (req, res) => {
  await FinanceUser.findByIdAndDelete(req.params.id);
  req.flash('success', 'ユーザーを削除しました');
  res.redirect('/admin/users');
});

//アクセスログ
// ログ表示
router.get('/logs', isAdmin, async (req, res) => {
  const LIMIT = 200;
  const filters = parseLogFilters(req.query);
  const loginQuery = buildLoginQuery(filters.login);
  const pageQuery = buildPageQuery(filters.page);
  const actionQuery = buildActionQuery(filters.action);
  const historyQuery = buildHistoryQuery(filters.history);

  const [
    loginLogs, loginCount,
    pageLogs, pageCount,
    actionLogs, actionCount, actionNames,
    serverLogs, serverCount,
    latestJobRuns,
    pageLogRetentionDays
  ] = await Promise.all([
    Log.find(loginQuery).sort({ timestamp: -1 }).limit(LIMIT).lean(),
    Log.countDocuments(loginQuery),
    Log.find(pageQuery).sort({ timestamp: -1 }).limit(LIMIT).lean(),
    Log.countDocuments(pageQuery),
    Log.find(actionQuery).sort({ timestamp: -1 }).limit(LIMIT).lean(),
    Log.countDocuments(actionQuery),
    Log.distinct('action', { type: 'action' }),
    ServerLog.find(historyQuery).sort({ timestamp: -1 }).limit(LIMIT).lean(),
    ServerLog.countDocuments(historyQuery),
    // 定期処理ごとの最終実行結果（結果での絞り込みは最終実行に対して行う）
    ServerLog.aggregate([
      { $match: { kind: 'job' } },
      { $sort: { timestamp: -1 } },
      { $group: { _id: '$name', latest: { $first: '$$ROOT' } } },
      { $replaceRoot: { newRoot: '$latest' } },
      { $match: buildJobsMatch(filters.jobs) },
      { $sort: { name: 1 } }
    ]),
    getPageLogRetentionDays()
  ]);

  res.render('admin/log', {
    loginLogs,
    pageLogs,
    actionLogs,
    serverLogs,
    latestJobRuns,
    counts: { login: loginCount, page: pageCount, action: actionCount, history: serverCount },
    limit: LIMIT,
    actionNames: actionNames.filter(Boolean).sort(),
    filters,
    activeTab: resolveActiveTab(req.query),
    filterUrls: Object.fromEntries(LOG_TABS.map(tab => [tab, {
      clear: `/admin/logs${toQueryString(filters, { tab, omitTab: tab })}`,
      hidden: hiddenFieldsExcept(filters, tab),
      active: isFiltered(filters[tab])
    }])),
    serverLogRetentionDays: ServerLog.RETENTION_DAYS,
    pageLogRetention: { days: pageLogRetentionDays, min: MIN_RETENTION_DAYS, max: MAX_RETENTION_DAYS }
  });
});

// ページアクセスログの保存期間を変更し、期間を過ぎたログをすぐに削除する
router.post('/logs/page-retention', isAdmin, async (req, res) => {
  const backUrl = '/admin/logs?tab=page';
  const days = parseRetentionDays(req.body.retentionDays);
  if (days === null) {
    req.flash('error', `保存期間は${MIN_RETENTION_DAYS}〜${MAX_RETENTION_DAYS}日の整数で指定してください`);
    return res.redirect(backUrl);
  }
  try {
    await setPageLogRetentionDays(days, req.user.username);
    await logAction({ req, action: '更新', target: `ページアクセスログ保存期間（${days}日）` });
    const { deletedCount } = await deleteExpiredPageLogs({ days });
    req.flash('success', `ページアクセスログの保存期間を${days}日に変更しました（期間を過ぎたログ ${deletedCount.toLocaleString('ja-JP')}件を削除）`);
  } catch (err) {
    console.error('ページアクセスログ保存期間の更新に失敗:', err);
    req.flash('error', '保存期間の更新に失敗しました');
  }
  return res.redirect(backUrl);
});

// 保存期間を過ぎたページアクセスログを毎日削除する
scheduleCron('0 4 * * *', async (job) => {
  if (mongoose.connection.readyState !== 1) return;
  const { retentionDays, deletedCount } = await deleteExpiredPageLogs();
  job.count(`削除（保存期間${retentionDays}日）`, deletedCount);
}, {
  name: 'ページアクセスログの削除',
  timezone: 'Asia/Tokyo',
  noOverlap: true
});

//　グループ管理
router.get('/groups', isAdmin, async (req, res) => {
  const groups = await Group.find({})
    .populate('members')
    .populate('createdBy')
    .sort({ createdAt: -1 });

  const groupData = groups.map(g => ({
    _id: g._id,
    group_name: g.group_name,
    memberCount: g.members.length,
    createdBy: g.createdBy?.username || '不明',
    createdAt: g.createdAt,
    updatedAt: g.updatedAt
  }));

  res.render('admin/groups', { groups: groupData });
});

// グループ情報編集画面表示
router.get('/groups/:id/edit', isAdmin, async (req, res) => {
  const group = await Group.findById(req.params.id).populate('members').populate('createdBy');
  const users = await FinanceUser.find({});
  if (!group) {
    req.flash('error', 'グループが見つかりません');
    return res.redirect('/admin/groups');
  }
  res.render('admin/groupForm', { group, users });
});

// グループ情報更新処理
router.put('/groups/:id', isAdmin, async (req, res) => {
  const { group_name, createdBy } = req.body;
  await Group.findByIdAndUpdate(req.params.id, {
    group_name,
    createdBy,
    updatedAt: new Date()
  });
  await logAction({ req, action: '更新', target: 'グループ管理' });
  req.flash('success', 'グループ情報を更新しました');
  res.redirect('/admin/groups');
});

// グループ削除処理
router.post('/groups/:id/delete', isAdmin, async (req, res) => {
  await Group.findByIdAndDelete(req.params.id);
  await logAction({ req, action: '削除', target: 'グループ管理' });
  req.flash('success', 'グループを削除しました');
  res.redirect('/admin/groups');
});

//管理画面でのお問合せ一覧表示 (GET /admin/inquiries)
router.get('/inquiries', isAdmin, async (req, res) => {
  const inquiries = await Inquiry.find()
    .populate('user', 'displayname username email')
    .sort({ entry_date: -1 });
  res.render('admin/inquiries', { inquiries });
});

//詳細表示 (GET /admin/inquiries/:id)
router.get('/inquiries/:id', isAdmin, async (req, res) => {
  const inquiry = await Inquiry.findById(req.params.id)
    .populate('user', 'displayname username email')
    .populate('messages.sender', 'displayname username email');
  if (!inquiry) {
    req.flash('error', 'お問い合わせが見つかりません');
    return res.redirect('/admin/inquiries');
  }
  res.render('admin/inquiryDetail', { inquiry });
});

//返信処理 (POST /admin/inquiries/:id/reply)
router.post('/inquiries/:id/reply', isAdmin, async (req, res) => {
  const { replyContent, mail_delivery = 'on' } = req.body;
  const inquiry = await Inquiry.findById(req.params.id).populate('user', 'email');
  if (!inquiry) {
    req.flash('error', 'お問い合わせが見つかりません');
    return res.redirect('/admin/inquiries');
  }
  // メッセージ追加
  const message = {
    content: replyContent,
    sender: req.user._id,
    isAdmin: true,
    mail_delivery: mail_delivery === 'on',
    mail_sent: false,
    entry_date: new Date()
  };
  inquiry.messages.push(message);
  // サポートからの返信は未読として扱う
  inquiry.isRead = false;
  inquiry.closed = req.body.closed === 'on';
  await inquiry.save();

  await Inquiry.findByIdAndUpdate(req.params.id, {
    isRead: false
  });

  // メール送信
  await sendMail({
    to: inquiry.user.email,
    subject: `[回答] ${inquiry.title}`,
    templateName: 'otoiawaseRes',
    templateData: {
      replyContent,
      userEmail: inquiry.user.email,
      title: inquiry.title
    }
  });
  
  // mail_sent フラグ更新
  await Inquiry.findByIdAndUpdate(req.params.id, {
    $set: { 'messages.$[elem].mail_sent': true }
  }, { arrayFilters: [{ 'elem.entry_date': message.entry_date }] });

  req.flash('success', '返信を送信しました');
  res.redirect(`/admin/inquiries/${req.params.id}`);
});

//Q & A管理
// Q&A新規登録画面表示 OK
router.get('/qaEntry', isAdmin, async (req, res) => {
  const qas = await Qa.find().sort({ update_date: -1 });
  const qaCategories = ['サービス全般', '会員について', 'All About me', '家計簿', '資産管理', 'Dashboard', 'その他'];
  res.render('admin/qaEntry', { qas, qaCategories, qa: null });
});

// Q&A新規登録処理
router.post('/qaEntry', isAdmin, async (req, res) => {
  const { qa_category, qa_question, qa_answer, url, faq_flag } = req.body;
  await Qa.create({
    qa_category,
    qa_question,
    qa_answer,
    url,
    faq_flag: faq_flag === 'on',
    entry_date: new Date()
  });
  req.flash('success', 'Q&Aを登録しました');
  res.redirect('/admin/qa');
});


// Q&A一覧表示ページ（詳細操作） OK
router.get('/qa', isAdmin, async (req, res) => {
  const qas = await Qa.find().sort({ update_date: -1 });
  res.render('admin/qaTop', { qas });
});

// 編集画面表示
router.get('/qaEntry/:id/edit', isAdmin, async (req, res) => {
  const qa = await Qa.findById(req.params.id);
  if (!qa) {
    req.flash('error', 'Q&Aが見つかりません');
    return res.redirect('/admin/qa');
  }
  const qaCategories = ['サービス全般', '会員について', 'All About me', '家計簿', '資産管理', 'Dashboard', 'その他'];
  res.render('admin/qaEntry', { qa, qaCategories });
});

// 更新処理
router.put('/qaEntry/:id', isAdmin, async (req, res) => {
  const { qa_category, qa_question, qa_answer, url, faq_flag } = req.body;
  await Qa.findByIdAndUpdate(req.params.id, {
    qa_category,
    qa_question,
    qa_answer,
    url,
    faq_flag: faq_flag === 'on',
    update_date: new Date()
  });
  req.flash('success', 'Q&Aを更新しました');
  res.redirect('/admin/qa');
});

// 削除処理
router.delete('/qaEntry/:id', isAdmin, async (req, res) => {
  await Qa.findByIdAndDelete(req.params.id);
  req.flash('success', 'Q&Aを削除しました');
  res.redirect('/admin/qa');
});

// OCRログの一覧表示
router.get('/ocrs', isAdmin, async (req, res) => {
  // Find all logs, include original and corrected
  const ocrLogs = await OcrLog.find({}).sort({ createdAt: -1 }).limit(100);
  res.render('admin/ocr', {
    ocrLogs,
    showCorrection: true
  });
});

// カテゴリ辞書 管理画面表示（DBから取得）
router.get('/dictionary', isAdmin, async (req, res) => {
  try {
    const entries = await dictentry.find({});
    res.render('admin/dictionary', { dictionary: entries, ex_cfs });
  } catch (err) {
    console.error('辞書読み込みエラー:', err);
    req.flash('error', '辞書の読み込み中にエラーが発生しました');
    res.redirect('/admin');
  }
});

// カテゴリ辞書 保存処理（DBに保存）
router.post('/dictionary/save', isAdmin, async (req, res) => {
  let words = req.body.words || [];
  let categories = req.body.categories || [];

  if (!Array.isArray(words)) words = typeof words === 'string' ? [words] : [];
  if (!Array.isArray(categories)) categories = typeof categories === 'string' ? [categories] : [];

  const updatedEntries = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i]?.trim();
    const category = categories[i]?.trim();
    if (word && category) {
      updatedEntries.push({ word, category });
    }
  }

  try {
    await dictentry.deleteMany({});
    if (updatedEntries.length > 0) {
      await dictentry.insertMany(updatedEntries);
      // DBから再取得してJSONファイルに書き出し
      const latestEntries = await dictentry.find({});
      const dictData = {};
      latestEntries.forEach(entry => {
        dictData[entry.word] = entry.category;
      });
      fs.writeFileSync(dictPath, JSON.stringify(dictData, null, 2), 'utf-8');
    }
    req.flash('success', '辞書を更新しました');
    res.redirect('/admin/dictionary');
  } catch (err) {
    console.error('辞書保存エラー:', err);
    req.flash('error', '辞書の保存中にエラーが発生しました');
    res.redirect('/admin/dictionary');
  }
});

// Planner申込み一覧表示
router.get('/planner', isAdmin, async (req, res) => {
  const planners = await Planner.find().populate('user').sort({ entry_date: -1 });
  res.render('admin/planner', { planners });
});

// Planner承認処理
router.post('/planner/:id/approve', isAdmin, async (req, res) => {
  try {
    const planner = await Planner.findById(req.params.id).populate('user');
    if (!planner || !planner.user) {
      req.flash('error', '申込情報が見つかりません');
      return res.redirect('/admin/planner');
    }

    planner.adopt = '採用';
    await planner.save();

    await FinanceUser.findByIdAndUpdate(planner.user._id, {
      isPlanner: true,
      update_date: new Date()
    });

    // PlannerグループIDの取得（固定IDや別の方法で定義されている前提）
    const plannerGroupId = process.env.PLANNER_GROUP_ID;
    if (plannerGroupId) {
      const plannerGroup = await Group.findById(plannerGroupId);
      if (!plannerGroup) {
        throw new Error('Plannerグループが見つかりません');
      }
      if (!plannerGroup.members.some(id => id.equals(planner.user._id))) {
        plannerGroup.members.push(planner.user._id);
        await plannerGroup.save();
      }
    }

    await sendMail({
      to: planner.user.email,
      subject: '【All About me】Planner承認のお知らせ',
      templateName: 'planner_yes',
      templateData: {
        user: planner.user,
        inviteUrl: `${process.env.BASE_URL}/group/group_accept/${plannerGroupId}?email=${planner.user.email}`
      }
    });

    req.flash('success', 'Plannerを承認しました');
    res.redirect('/admin/planner');
  } catch (err) {
    console.error('承認処理エラー:', err);
    req.flash('error', '承認処理でエラーが発生しました');
    res.redirect('/admin/planner');
  }
});

// Planner不承認処理
router.post('/planner/:id/reject', isAdmin, async (req, res) => {
  try {
    const planner = await Planner.findById(req.params.id).populate('user');
    if (!planner || !planner.user) {
      req.flash('error', '申込情報が見つかりません');
      return res.redirect('/admin/planner');
    }

    planner.adopt = '不採用';
    await planner.save();

    await sendMail({
      to: planner.user.email,
      subject: '【All About me】Planner申請結果のお知らせ',
      templateName: 'planner_no',
      templateData: {
        user: planner.user
      }
    });

    req.flash('success', 'Plannerを不承認にしました');
    res.redirect('/admin/planner');
  } catch (err) {
    console.error('不承認処理エラー:', err);
    req.flash('error', '不承認処理でエラーが発生しました');
    res.redirect('/admin/planner');
  }
});

// Planner申し込み削除処理
router.delete('/planner/:id', isAdmin, async (req, res) => {
  try {
    await Planner.findByIdAndDelete(req.params.id);
    req.flash('success', 'Planner申込みを削除しました');
    res.redirect('/admin/planner');
  } catch (err) {
    console.error('削除処理エラー:', err);
    req.flash('error', '削除処理でエラーが発生しました');
    res.redirect('/admin/planner');
  }
});



module.exports = router;
