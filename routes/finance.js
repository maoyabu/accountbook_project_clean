const express = require('express');
const router = express.Router();
const { buildPaymentSearchOptions } = require('../Utils/paymentSearchOptions');
const { isGroupServiceEnabled } = require('../Utils/groupServices');
const { resolveFinanceListDisplay } = require('../Utils/financeListDisplay');
const catchAsync = require('../Utils/catchAsync');
const ExpressError = require('../Utils/ExpressError');
const Finance = require('../models/finance');
const OCRLog = require('../models/ocrs');
const { financeSchema } = require('../schemas');
const mongoose = require('mongoose');
const methodOverride = require('method-override');
const FinanceUser = require('../models/users');
const Budget = require('../models/finance_ex_budget');
const Items = require('../models/finance_items');
const PersonalBudget = require('../models/finance_ex_budget_personal');
const PersonalItem = require('../models/finance_items_personal');
const PaymentItem = require('../models/paymentItems');
const { analyzeReceipt } = require('../Utils/receipt');
const { prepareReceiptImage } = require('../Utils/receipt/image');
const { buildHistoryMap } = require('../Utils/receipt/category');
const DictEntry = require('../models/dictentry');
const { scheduleCron } = require('../Utils/cronSchedule');
const Group = require('../models/groups');
const FinanceBudgetNotice = require('../models/finance_budget_notice');
const { sendMail } = require('../Utils/mailer');
const { sendFinanceDailySummaries, getTokyoDateParts } = require('../Utils/financeDailySummary');
const MatometeSetting = require('../models/matomete_setting');
const FinanceBudgetNoticeSetting = require('../models/finance_budget_notice_setting');
const FinanceItemCategoryGroup = require('../models/finance_item_category_group');
const FinanceBudgetMaster = require('../models/finance_budget_master');
const BudgetTemplate = require('../models/budgetTemplate');
const RegularEntry = require('../models/finance_regularEntry');
const CategoryMapping = require('../models/categoryMapping');
const {
  SUGGESTED_CATEGORIES,
  normalizeMasterItems,
  parseUseCategories,
  buildCategoryGroupsFromMaster,
  buildMasterFromLegacy,
  buildPersonalSelectionRows,
  parsePersonalSelection,
  diffMasterItems,
  toTemplateOptions
} = require('../Utils/budgetMaster');
const FinanceCloseStatus = require('../models/finance_close_status');
const FinanceCloseGroup = require('../models/finance_close_group');
const FinanceCloseYearStatus = require('../models/finance_close_year_status');
const FinanceCloseYearGroup = require('../models/finance_close_year_group');
const {
  normalizeFiscalStartMonth,
  getFiscalYearForDate,
  getPreviousFiscalYearMeta,
  getFiscalYearStartDateInCalendarYear,
  getFiscalYearRange
} = require('../Utils/fiscalYear');
const {
  FINANCE_QUICK_MENU_ITEMS,
  normalizeQuickMenuItems,
  buildQuickMenuItems
} = require('../Utils/financeQuickMenu');
const { fetchPublishedInfosForGroup } = require('../Utils/infoDelivery');

// 必要なモジュール
const multer = require('multer');

//レシートの画像を保管する
const path = require('path');
// レシートの画像を保管する
const upload = multer({
  dest: path.join(__dirname, '../public/uploads/receipts'),
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ok = /^image\/(jpeg|png|heic|heif)$/i.test(file.mimetype);
    if (ok) return cb(null, true);
    cb(new Error('許可されていないファイル種別です'));
  }
});
let visionClient;
function getVisionClient() {
  if (visionClient) return visionClient;
  const vision = require('@google-cloud/vision');
  visionClient = new vision.ImageAnnotatorClient();
  return visionClient;
}
const fs = require('fs');
const pathLib = require('path');


const { isLoggedIn, logAction } = require('../middleware');
const sanitizeReturnPath = (value, fallback = '') => {
  const path = String(value || '').trim();
  if (!path) return fallback;
  if (!path.startsWith('/') || path.startsWith('//')) return fallback;
  return path;
};
const getListRedirect = (req) => sanitizeReturnPath(req.session?.financeListReturn, '/finance/list');
const getPreviousMonthMeta = (baseDate = new Date()) => {
  const target = new Date(baseDate.getFullYear(), baseDate.getMonth() - 1, 1);
  const monthKey = `${target.getFullYear()}-${String(target.getMonth() + 1).padStart(2, '0')}`;
  const monthLabel = `${target.getFullYear()}年${target.getMonth() + 1}月度`;
  const start = new Date(target.getFullYear(), target.getMonth(), 1, 0, 0, 0, 0);
  const end = new Date(target.getFullYear(), target.getMonth() + 1, 0, 23, 59, 59, 999);
  return { monthKey, monthLabel, start, end, year: String(target.getFullYear()) };
};
const getPreviousYearMeta = (baseDate = new Date(), startMonth = 1) => {
  return getPreviousFiscalYearMeta(baseDate, startMonth);
};
//selectedの選択肢をここで定義
const la_cfs = ['Please Choice','支出','収入','控除','貯蓄'];
const defaultInItems = ['Please Choice','給与','賞与','その他'];
const defaultDeduCfs = ['Please Choice','所得税','住民税','健康保険料','厚生年金保険料','介護保険','雇用保険','その他控除'];
const defaultSavingCfs = ['Please Choice', '貯金', '生命保険', 'その他貯金'];
let in_items = [...defaultInItems];
let dedu_cfs = [...defaultDeduCfs];
let saving_cfs = [...defaultSavingCfs];
const ex_cfs = [
      '副食物費','主食費1','主食費2','調味料','光熱費','住宅・家具費',
      '衣服費','教育費','交際費','教養費','娯楽費','保険・衛生費',
      '職業費','特別費','公共費','車関連費','通信費','外税'
    ];
//const pay_cfs = []; // PaymentItemから取得に変更
const whos = []; //activeGrouopIdから読み込む

const getCurrentFiscalYear = (startMonth = 1) => {
  return getFiscalYearForDate(new Date(), startMonth) ?? new Date().getFullYear();
};

const getGroupFiscalStartMonth = async (groupId) => {
  if (!groupId) return 1;
  const group = await Group.findById(groupId).select('financeFiscalStartMonth');
  return normalizeFiscalStartMonth(group?.financeFiscalStartMonth);
};

const parseDateValue = (value) => {
  if (!value) return null;
  const dt = new Date(value);
  if (Number.isNaN(dt.getTime())) return null;
  return dt;
};

const resolveFiscalYearForValue = (value, startMonth = 1) => {
  const dt = parseDateValue(value);
  if (dt) {
    return getFiscalYearForDate(dt, startMonth) ?? dt.getFullYear();
  }
  return getCurrentFiscalYear(startMonth);
};

// Financeトップ
router.get('/top', isLoggedIn, async (req, res) => {
  try {
    const activeGroupId = req.session.activeGroupId;
    if (!activeGroupId) {
      req.flash('error', 'アクティブなグループが選択されていません');
      return res.redirect('/login');
    }

    const objectId = typeof activeGroupId === 'string'
      ? new mongoose.Types.ObjectId(activeGroupId)
      : activeGroupId;

    const today = new Date();
    const fiscalStartMonth = await getGroupFiscalStartMonth(objectId);
    const monthStart = new Date(today.getFullYear(), today.getMonth(), 1, 0, 0, 0, 0);
    const monthEnd = new Date(today.getFullYear(), today.getMonth() + 1, 0, 23, 59, 59, 999);
    const monthStartStr = monthStart.toISOString().split('T')[0];
    const monthEndStr = monthEnd.toISOString().split('T')[0];
    const daysInMonth = monthEnd.getDate();
    const dayRate = Math.round((today.getDate() / daysInMonth) * 1000) / 10;
    const weekdayLabels = ['日', '月', '火', '水', '木', '金', '土'];
    const prevDayCount = Math.max(today.getDate() - 1, 0);
    const dayRatePrev = Math.round((prevDayCount / daysInMonth) * 1000) / 10;
    const todayMeta = {
      year: today.getFullYear(),
      month: today.getMonth() + 1,
      day: today.getDate(),
      weekday: weekdayLabels[today.getDay()],
      dayRate,
      dayRatePrev
    };
    const fiscalYear = getFiscalYearForDate(today, fiscalStartMonth) ?? today.getFullYear();
    const yearStr = String(fiscalYear);
    const infos = await fetchPublishedInfosForGroup(objectId, today);

    const budgets = await Budget.find({ group: objectId, year: yearStr }).sort({ display_order: 1 }).lean();
    const budgetMap = new Map(budgets.map(b => [b.expense_item || '未分類', Number(b.budget) || 0]));
    const totalBudget = Array.from(budgetMap.values()).reduce((sum, v) => sum + v, 0);

    const expenseAgg = await Finance.aggregate([
      {
        $match: {
          group: objectId,
          cf: '支出',
          date: { $gte: monthStart, $lte: monthEnd }
        }
      },
      { $group: { _id: '$expense_item', total: { $sum: '$amount' } } }
    ]);
    const actualMap = new Map(expenseAgg.map(r => [r._id || '未分類', Number(r.total) || 0]));
    const totalActual = Array.from(actualMap.values()).reduce((sum, v) => sum + v, 0);
    const totalRate = totalBudget > 0 ? Math.round((totalActual / totalBudget) * 1000) / 10 : 0;

    const budgetItems = budgets.map(b => {
      const name = b.expense_item || '未分類';
      const budget = Number(b.budget) || 0;
      const actual = actualMap.get(name) || 0;
      const rate = budget > 0 ? Math.round((actual / budget) * 1000) / 10 : 0;
      return {
        name,
        budget,
        actual,
        rate,
        over: rate > dayRate
      };
    }).sort((a, b) => {
      if (a.over === b.over) return b.rate - a.rate;
      return a.over ? -1 : 1;
    });

    const recentFinances = await Finance.find({
      group: objectId,
      user: req.user._id
    })
      .sort({ date: -1, entry_date: -1 })
      .limit(5)
      .populate('user');

    const { monthKey: closeMonthKey, monthLabel: closeMonthLabel } = getPreviousMonthMeta(today);
    const closeGroup = await Group.findById(objectId).populate('members').populate('createdBy');
    const closeNormalizeId = (value) => {
      if (!value) return null;
      if (typeof value === 'string') return value;
      if (value._id) return value._id.toString();
      return null;
    };
    const closeMemberMap = new Map();
    (closeGroup?.members || []).forEach((member) => {
      if (!isGroupServiceEnabled(member, objectId, 'finance')) return;
      const id = closeNormalizeId(member);
      if (!id) return;
      closeMemberMap.set(id, {
        id,
        name: member.displayname || member.username || '未設定'
      });
    });
    if (isGroupServiceEnabled(closeGroup?.createdBy, objectId, 'finance')) {
      const id = closeNormalizeId(closeGroup.createdBy);
      if (id && !closeMemberMap.has(id)) {
        closeMemberMap.set(id, {
          id,
          name: closeGroup.createdBy.displayname || closeGroup.createdBy.username || '未設定'
        });
      }
    }
    const closeMemberIds = Array.from(closeMemberMap.keys())
      .filter(id => mongoose.Types.ObjectId.isValid(id))
      .map(id => new mongoose.Types.ObjectId(id));
    const closeStatuses = closeMemberIds.length > 0
      ? await FinanceCloseStatus.find({
        group: objectId,
        month: closeMonthKey,
        user: { $in: closeMemberIds }
      }).lean()
      : [];
    const closeStatusMap = new Map(
      closeStatuses.map(s => [s.user.toString(), s.completed === true])
    );
    const closeMembers = Array.from(closeMemberMap.values()).map(m => ({
      id: m.id,
      name: m.name,
      completed: closeStatusMap.get(m.id) === true,
      isSelf: req.user && m.id === req.user._id.toString()
    }));

    const { year: closeYearValue, yearLabel: closeYearLabel, start: closeYearStart, end: closeYearEnd } = getPreviousFiscalYearMeta(today, fiscalStartMonth);
    const yearStatuses = closeMemberIds.length > 0
      ? await FinanceCloseYearStatus.find({
        group: objectId,
        year: closeYearValue,
        user: { $in: closeMemberIds }
      }).lean()
      : [];
    const yearStatusMap = new Map(
      yearStatuses.map(s => [s.user.toString(), s.completed === true])
    );
    const closeYearMembers = Array.from(closeMemberMap.values()).map(m => ({
      id: m.id,
      name: m.name,
      completed: yearStatusMap.get(m.id) === true,
      isSelf: req.user && m.id === req.user._id.toString()
    }));

    const AssetInventory = require('../models/assetInventory');
    const latestInventory = await AssetInventory.findOne({ group: objectId }).sort({ inventoryMonth: -1 });
    let totalYen = 0;
    let totalByCf = { '金融資産': 0, '実物資産': 0, '無形資産': 0, '負債': 0 };
    let inventoryLabel = '未登録';

    if (latestInventory) {
      totalYen = latestInventory.totalYen || 0;
      const invTotals =
        latestInventory.totalByCf instanceof Map
          ? Object.fromEntries(latestInventory.totalByCf)
          : latestInventory.totalByCf || {};
      Object.keys(totalByCf).forEach((key) => {
        totalByCf[key] = invTotals[key] || 0;
      });
      const invDate = latestInventory.inventoryMonth;
      if (invDate) {
        inventoryLabel = `${invDate.getFullYear()}年${String(invDate.getMonth() + 1).padStart(2, '0')}月`;
      }
    }

    res.render('finance/top', {
      budgetSummary: {
        totalBudget,
        totalActual,
        totalRate,
        dayRate,
        items: budgetItems
      },
      budgetMonthRange: {
        start: monthStartStr,
        end: monthEndStr
      },
      closeStatus: {
        monthLabel: closeMonthLabel,
        members: closeMembers
      },
      closeYearStatus: {
        yearLabel: closeYearLabel,
        yearValue: closeYearValue,
        members: closeYearMembers
      },
      fiscalStartMonth,
      todayMeta,
      infos,
      recentFinances,
      totalYen,
      totalByCf,
      inventoryLabel
    });
  } catch (error) {
    console.error('Financeトップ取得エラー:', error);
    res.status(500).send('サーバーエラーが発生しました');
  }
});

function extractYearFromDate(dateValue) {
  if (!dateValue) return null;
  const dt = new Date(dateValue);
  if (Number.isNaN(dt.getTime())) return null;
  return String(dt.getFullYear());
}

async function fetchItemsByYear(groupId, laCf, year) {
  const yearStr = year ? String(year) : null;
  let items = [];
  if (yearStr) {
    items = await Items.find({ group: groupId, la_cf: laCf, year: yearStr }).sort({ display_order: 1 });
  }
  if (items.length === 0) {
    items = await Items.find({ group: groupId, la_cf: laCf, year: { $exists: false } }).sort({ display_order: 1 });
  }
  return items;
}

async function fetchExpenseItemsByYear(groupId, year, startMonth = 1) {
  const yearStr = year ? String(year) : String(getCurrentFiscalYear(startMonth));
  const budgetItems = await Budget.find({ group: groupId, year: yearStr }).sort({ display_order: 1 });
  if (budgetItems.length === 0) {
    return ['Please Choice', ...ex_cfs];
  }
  return ['Please Choice', ...budgetItems.map(item => item.expense_item)];
}

async function loadCfItems(req, year, startMonth = 1) {
  const groupId = req.session.activeGroupId;
  const targetYear = year ? String(year) : String(getCurrentFiscalYear(startMonth));
  in_items = [...defaultInItems];
  dedu_cfs = [...defaultDeduCfs];
  saving_cfs = [...defaultSavingCfs];
  const incomeItems = await fetchItemsByYear(groupId, '収入項目', targetYear);
  if (incomeItems.length > 0) {
    in_items = ['Please Choice', ...incomeItems.map(i => i.item)];
  }

  const deductionItems = await fetchItemsByYear(groupId, '控除項目', targetYear);
  if (deductionItems.length > 0) {
    dedu_cfs = ['Please Choice', ...deductionItems.map(i => i.item)];
  }

  const savingItems = await fetchItemsByYear(groupId, '貯蓄項目', targetYear);
  if (savingItems.length > 0) {
    saving_cfs = ['Please Choice', ...savingItems.map(i => i.item)];
  }

  // 支払方法(pay_cfs)をDB(PaymentItem)から取得（ログインユーザーのみに絞る）
  const payItems = await PaymentItem.find({ group: groupId, user: req.user._id }).sort({ display_order: 1 });
  global.pay_cfs = ['Please Choice', ...payItems.map(p => p.paymentItem)];
  return { in_items, dedu_cfs, saving_cfs };
}

const normalizeIdString = (value) => {
  if (!value) return '';
  if (typeof value === 'string') return value;
  if (value._id) return value._id.toString();
  return value.toString();
};

const appendMissingOption = (options = [], value) => {
  if (!value) return options;
  return options.includes(value) ? options : [...options, value];
};

const serializeFinanceUsers = (users = []) => users.map((user) => ({
  id: normalizeIdString(user._id),
  name: user.displayname || user.username || '未設定'
}));

const normalizeSubTag = (value) => (typeof value === 'string' ? value.trim() : '');

const getFrequentFinanceTags = async (groupId, userId = null) => {
  if (!groupId) return [];
  let hiddenTagNames = new Set();
  if (userId) {
    const user = await FinanceUser.findById(userId).select('financeHiddenCommonTags').lean();
    hiddenTagNames = new Set(
      (user?.financeHiddenCommonTags || [])
        .filter(item => normalizeIdString(item?.group) === normalizeIdString(groupId))
        .map(item => normalizeSubTag(item?.name))
        .filter(Boolean)
    );
  }
  const rows = await Finance.aggregate([
    {
      $match: {
        group: new mongoose.Types.ObjectId(groupId),
        sub_tag: { $exists: true, $nin: ['', null] }
      }
    },
    {
      $group: {
        _id: {
          category: '$expense_item',
          tag: '$sub_tag'
        },
        count: { $sum: 1 }
      }
    },
    { $sort: { count: -1, '_id.tag': 1 } }
  ]);

  const grouped = new Map();
  rows.forEach((row) => {
    const tag = normalizeSubTag(row?._id?.tag);
    if (!tag) return;
    if (hiddenTagNames.has(tag)) return;
    const category = row?._id?.category || '';
    if (!grouped.has(category)) grouped.set(category, []);
    const tags = grouped.get(category);
    if (tags.length < 12 && !tags.some(item => item.name === tag)) {
      tags.push({ name: tag, count: row.count || 0 });
    }
  });

  return Array.from(grouped.entries()).map(([category, tags]) => ({ category, tags }));
};

async function getFinanceEditableGroupsForUser(userId) {
  const currentUser = await FinanceUser.findById(userId).populate('groups');
  const availableGroups = Array.isArray(currentUser?.groups)
    ? currentUser.groups.filter(group => isGroupServiceEnabled(currentUser, group._id, 'finance'))
    : [];
  const availableGroupIds = new Set(availableGroups.map(group => normalizeIdString(group._id)));
  return { currentUser, availableGroups, availableGroupIds };
}

async function buildFinanceFormOptions({ groupId, year, preserveValues = null, userId = null }) {
  const exExpenseItems = await fetchExpenseItemsByYear(groupId, year);
  const incomeItems = await fetchItemsByYear(groupId, '収入項目', year);
  const deductionItems = await fetchItemsByYear(groupId, '控除項目', year);
  const savingItems = await fetchItemsByYear(groupId, '貯蓄項目', year);

  let inItems = incomeItems.length > 0
    ? ['Please Choice', ...incomeItems.map(i => i.item)]
    : [...defaultInItems];
  let deduItems = deductionItems.length > 0
    ? ['Please Choice', ...deductionItems.map(i => i.item)]
    : [...defaultDeduCfs];
  let savingCfs = savingItems.length > 0
    ? ['Please Choice', ...savingItems.map(i => i.item)]
    : [...defaultSavingCfs];

  let exCfs = [...exExpenseItems];
  if (preserveValues) {
    exCfs = appendMissingOption(exCfs, preserveValues.expense_item);
    inItems = appendMissingOption(inItems, preserveValues.income_item);
    deduItems = appendMissingOption(deduItems, preserveValues.dedu_item);
    savingCfs = appendMissingOption(savingCfs, preserveValues.saving_item);
  }

  let allUsers = await FinanceUser.find({ groups: groupId })
    .select('displayname username servicesByGroup')
    .sort({ displayname: 1, username: 1 });
  allUsers = allUsers.filter(user => isGroupServiceEnabled(user, groupId, 'finance'));

  const memberIds = allUsers
    .map(user => user._id)
    .filter(Boolean);
  const rawPayItems = memberIds.length > 0
    ? await PaymentItem.find({ group: groupId, user: { $in: memberIds } })
      .sort({ display_order: 1, paymentItem: 1 })
    : [];
  const seenPayItems = new Set();
  let payCfs = ['Please Choice'];
  rawPayItems.forEach((item) => {
    if (!item?.paymentItem || seenPayItems.has(item.paymentItem)) return;
    seenPayItems.add(item.paymentItem);
    payCfs.push(item.paymentItem);
  });

  if (preserveValues?.payment_type) {
    payCfs = appendMissingOption(payCfs, preserveValues.payment_type);
  }
  if (preserveValues?.userId) {
    const selectedUserId = normalizeIdString(preserveValues.userId);
    const hasSelectedUser = allUsers.some(user => normalizeIdString(user._id) === selectedUserId);
    if (!hasSelectedUser && mongoose.Types.ObjectId.isValid(selectedUserId)) {
      const selectedUser = await FinanceUser.findById(selectedUserId).select('displayname username servicesByGroup');
      if (selectedUser) {
        allUsers.push(selectedUser);
      }
    }
  }

  return {
    ex_cfs: exCfs,
    in_items: inItems,
    dedu_cfs: deduItems,
    saving_cfs: savingCfs,
    pay_cfs: payCfs,
    allUsers,
    common_tags: await getFrequentFinanceTags(groupId, userId)
  };
}

//ミドルウェア部分はschema定義を切り出したので、、、
const validatefinance = (req, res, next) => {
    const { error } = financeSchema.validate(req.body.finance, { allowUnknown: true });
    if (error) {
        const msg = error.details.map(detail => detail.message).join(',');
        throw new ExpressError(msg, 400);
    } else {
        //これが無いと正常なときに動作がここで止まるのでnextに処理を渡す用にする
        next();
    }
};

const resolveItemKeyForDuplicate = (financeData) => {
    switch (financeData?.cf) {
        case '支出':
            return 'expense_item';
        case '収入':
            return 'income_item';
        case '控除':
            return 'dedu_item';
        case '貯蓄':
            return 'saving_item';
        default:
            return null;
    }
};

const buildDuplicateQuery = (financeData) => {
    const dateObj = new Date(financeData.date);
    const startOfDay = new Date(dateObj);
    startOfDay.setHours(0, 0, 0, 0);
    const endOfDay = new Date(dateObj);
    endOfDay.setHours(23, 59, 59, 999);

    const itemKey = resolveItemKeyForDuplicate(financeData);
    const itemValue = itemKey ? (financeData[itemKey] || '') : '';

    const userId = financeData.user?._id || financeData.user;
    const groupId = financeData.group?._id || financeData.group;

    const query = {
        user: userId,
        group: groupId,
        date: { $gte: startOfDay, $lte: endOfDay },
        cf: financeData.cf,
        amount: Number(financeData.amount),
        payment_type: financeData.payment_type
    };
    if (itemKey && itemValue) {
        query[itemKey] = itemValue;
    }
    return query;
};

//formのリクエストが来たときにパースしてreq.bodyに入れてくれる
router.use(express.urlencoded({ extended: true }));
router.use(methodOverride('_method'));
router.use((req, res, next) => {
  res.locals.financeTagRegistrationEnabled = req.user?.financeTagRegistrationEnabled === true;
  next();
});

router.use(require('./financeCompact')({ isLoggedIn, getFinanceEditableGroupsForUser, buildFinanceFormOptions, getGroupFiscalStartMonth, resolveFiscalYearForValue, buildDuplicateQuery, sanitizeReturnPath, logAction }));

router.get('/search', isLoggedIn, async (req, res) => {
  const activeGroupId = req.session.activeGroupId;
  if (!activeGroupId) {
    req.flash('error', 'アクティブなグループが選択されていません');
    return res.redirect('/group_list');
  }

  const fiscalStartMonth = await getGroupFiscalStartMonth(activeGroupId);
  const yearForItems = getCurrentFiscalYear(fiscalStartMonth);
  await loadCfItems(req, yearForItems, fiscalStartMonth);

  // ex_cfsをfinance_ex_budgetから取得
  const budgetItems = await Budget.find({ group: activeGroupId, year: String(yearForItems) });
  const ex_cfs = ['Please Choice', ...budgetItems.map(item => item.expense_item)];

  // グループに所属するメンバー一覧を取得
  const group = await mongoose.model('Group').findById(activeGroupId).populate('members');
  const members = (group?.members || []).filter(member => isGroupServiceEnabled(member, activeGroupId, 'finance'));
  const memberIds = members.map(member => member._id);

  // 支払方法：グループ内の各ユーザーの支払方法を取得（ユーザー→表示順）
  const rawPayItems = await PaymentItem.find({
    group: activeGroupId,
    user: { $in: memberIds }
  }).populate('user').sort({ 'user.displayname': 1, display_order: 1 });

  // ユーザーごとに display_order 順でまとめて、重複表示を避ける
  const seenItems = new Set();
  const mergedPayCfs = ['Please Choice'];

  const groupedByUser = rawPayItems.reduce((acc, item) => {
    const uid = item.user?._id?.toString();
    if (!uid) return acc;
    if (!acc[uid]) acc[uid] = [];
    acc[uid].push(item);
    return acc;
  }, {});

  for (const uid of Object.keys(groupedByUser)) {
    const userItems = groupedByUser[uid];
    userItems.sort((a, b) => a.display_order - b.display_order);
    for (const item of userItems) {
      if (!seenItems.has(item.paymentItem)) {
        seenItems.add(item.paymentItem);
        mergedPayCfs.push(item.paymentItem);
      }
    }
  }

  // 検索対象のメンバーリスト取得
  const whos = await FinanceUser.find({ _id: { $in: memberIds } });

  res.render('finance/search', {
    page: 'search',
    la_cfs,
    ex_cfs,
    in_items,
    dedu_cfs,
    saving_cfs,
    pay_cfs: mergedPayCfs,
    paymentSearchOptions: buildPaymentSearchOptions(rawPayItems, mergedPayCfs, req.user._id),
    whos
  });
});

// 検索結果の表示
const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

router.post('/search', catchAsync(async (req, res) => {
    const { sortOrder, displayLimit, sortCriteria } = resolveFinanceListDisplay(req.body, 'update_date');
    const { date, date2, cf, expense_item, income_item, dedu_item, saving_item, payment_type, user, keyword, sub_tag } = req.body;

    // 検索クエリ用のオブジェクト
    let query = {};
    //activeGroupを検索条件に追加する
    const activeGroupId = req.session.activeGroupId;
    if (!activeGroupId) {
        req.flash('error', 'アクティブなグループが選択されていません');
        return res.redirect('/group_list');
    }
    query.group = new mongoose.Types.ObjectId(activeGroupId);
    // 開始日と終了日が指定されていれば、その範囲で検索
    if (date && date2) {
        // 日付を文字列からDate型に変換
        const startDate = new Date(date);
        const endDate = new Date(date2);

        // 無効な日付がある場合はエラーメッセージ
        if (isNaN(startDate.getTime()) || isNaN(endDate.getTime())) {
            return res.status(400).send("無効な日付が入力されています。");
        }

        // UTC時間に変換（タイムゾーンを一致させる）
        const startUtc = new Date(Date.UTC(startDate.getUTCFullYear(), startDate.getUTCMonth(), startDate.getUTCDate()));
        const endUtc = new Date(Date.UTC(endDate.getUTCFullYear(), endDate.getUTCMonth(), endDate.getUTCDate()));

        query.date = { $gte: startUtc, $lte: endUtc };
    } else if (date) {
        // 開始日だけが指定された場合、その日以降で検索
        const startDate = new Date(date);
        const startUtc = new Date(Date.UTC(startDate.getUTCFullYear(), startDate.getUTCMonth(), startDate.getUTCDate()));
        query.date = { $gte: startUtc };
    } else if (date2) {
        // 終了日だけが指定された場合、その日以前で検索
        const endDate = new Date(date2);
        const endUtc = new Date(Date.UTC(endDate.getUTCFullYear(), endDate.getUTCMonth(), endDate.getUTCDate()));
        query.date = { $lte: endUtc };
    }

    // 他の条件が指定されていれば、その条件で検索
    if (cf && cf !== 'Please Choice') {
        if (cf === '支出') {
            query.cf = { $in: ['支出', '控除'] };
        } else {
            query.cf = cf;
        }
    }
    if (expense_item && expense_item !== 'Please Choice') {
        query.expense_item = expense_item;
    }
    if (income_item && income_item !== 'Please Choice') {
        query.income_item = income_item;
    }
    if (dedu_item && dedu_item !== 'Please Choice') {
        query.dedu_item = dedu_item;
    }
    if (saving_item && saving_item !== 'Please Choice') {
        query.saving_item = saving_item;
    }
    if (payment_type && payment_type !== 'Please Choice') {
        query.payment_type = payment_type;
    }
    if (sub_tag && sub_tag !== 'Please Choice') {
        query.sub_tag = sub_tag;
    }
    if (user && user !== 'Please Choice' && mongoose.Types.ObjectId.isValid(user)) {
        query.user = new mongoose.Types.ObjectId(user);
    }
    if (keyword && keyword.trim()) {
        query.content = { $regex: escapeRegExp(keyword.trim()), $options: 'i' };
    }
    // 条件に一致するデータを取得
    const finances = await Finance.find(query).sort(sortCriteria).limit(displayLimit)
        .populate('user')  // ← displayname を使うために追加！
        .populate({
            path: 'group',
            populate: { path: 'createdBy' }
        });

    const count = await Finance.countDocuments(query);

    // 結果を検索結果ページに渡す
    const currentUser = await FinanceUser.findById(req.user._id).populate('groups');

    // フィルタバー用データ（支払種別はグループ全体から重複排除、メンバーはグループ）
    const group = await mongoose.model('Group').findById(activeGroupId).populate('members');
    const members = (group?.members || []).filter(member => isGroupServiceEnabled(member, activeGroupId, 'finance'));
    const memberIds = members.map(member => member._id);
    const rawPayItems = await PaymentItem.find({ group: activeGroupId, user: { $in: memberIds } }).populate('user').sort({ 'user.displayname': 1, display_order: 1 });
    const seenPay = new Set();
    const mergedPayCfs = ['Please Choice'];
    const groupedByUser = rawPayItems.reduce((acc, item) => {
      const uid = item.user?._id?.toString();
      if (!uid) return acc; if (!acc[uid]) acc[uid] = []; acc[uid].push(item); return acc;
    }, {});
    for (const uid of Object.keys(groupedByUser)) {
      const userItems = groupedByUser[uid]; userItems.sort((a,b)=>a.display_order-b.display_order);
      for (const it of userItems) { if (!seenPay.has(it.paymentItem)) { seenPay.add(it.paymentItem); mergedPayCfs.push(it.paymentItem); } }
    }

    // 候補リストの準備（区分2=明細項目用）
    const fiscalStartMonth = await getGroupFiscalStartMonth(activeGroupId);
    const yearForItems = getCurrentFiscalYear(fiscalStartMonth);
    await loadCfItems(req, yearForItems, fiscalStartMonth);
    const budgetItems = await Budget.find({ group: activeGroupId, year: String(yearForItems) });
    const ex_cfs = budgetItems.map(item => item.expense_item);
    const sub_tag_options = (await Finance.distinct('sub_tag', { group: new mongoose.Types.ObjectId(activeGroupId) }))
      .filter(v => v && v !== 'Please Choice')
      .sort();

    res.render('finance/search_results', {
        finances,
        count,
        page: 'search',
        sortOrder, displayLimit,
        currentUser,  // ← これを追加！
        enableFilterBar: true,
        filters: {
          from: date || '', to: date2 || '',
          payment_type: (payment_type && payment_type !== 'Please Choice') ? payment_type : 'Please Choice',
          sub_tag: sub_tag || '',
          user: (user && mongoose.Types.ObjectId.isValid(user)) ? user : '',
          cf, expense_item, income_item, dedu_item, saving_item,
          keyword: keyword || ''
        },
        pay_cfs: mergedPayCfs,
    paymentSearchOptions: buildPaymentSearchOptions(rawPayItems, mergedPayCfs, req.user._id),
        whos: members,
        la_cfs,
        ex_cfs,
        in_items,
        dedu_cfs,
        saving_cfs,
        sub_tag_options
        }); 
}));

// 検索結果（GET, 並び替え・追加絞り込み用）
router.get('/search/results', isLoggedIn, catchAsync(async (req, res) => {
  const { sortOrder, displayLimit, sortCriteria } = resolveFinanceListDisplay(req.query, 'update_date');
  // 正規化: 同名パラメータ重複による配列化を回避
  const pick = v => Array.isArray(v) ? v[v.length - 1] : v;
  const from = pick(req.query.from);
  const to = pick(req.query.to);
  const payment_type = pick(req.query.payment_type);
  const user = pick(req.query.user);
  const cf = pick(req.query.cf);
  const expense_item = pick(req.query.expense_item);
  const income_item = pick(req.query.income_item);
  const dedu_item = pick(req.query.dedu_item);
  const saving_item = pick(req.query.saving_item);
  const sub_tag = pick(req.query.sub_tag);
  const keyword = pick(req.query.keyword);
  const activeGroupId = req.session.activeGroupId;
  if (!activeGroupId) {
    req.flash('error', 'アクティブなグループが選択されていません');
    return res.redirect('/group_list');
  }

  const query = { group: new mongoose.Types.ObjectId(activeGroupId) };
  if (from || to) {
    const startDate = from ? new Date(from) : null;
    const endDate = to ? new Date(to) : null;
    if (startDate) startDate.setHours(0,0,0,0);
    if (endDate) endDate.setHours(23,59,59,999);
    query.date = {};
    if (startDate) query.date.$gte = startDate;
    if (endDate) query.date.$lte = endDate;
  }

  if (cf && cf !== 'Please Choice') {
    if (cf === '支出') {
      query.cf = { $in: ['支出', '控除'] };
    } else {
      query.cf = cf;
    }
  }
  if (expense_item && expense_item !== 'Please Choice') {
    query.expense_item = expense_item;
  }
  if (income_item && income_item !== 'Please Choice') {
    query.income_item = income_item;
  }
  if (dedu_item && dedu_item !== 'Please Choice') {
    query.dedu_item = dedu_item;
  }
  if (saving_item && saving_item !== 'Please Choice') {
    query.saving_item = saving_item;
  }
  if (payment_type && payment_type !== 'Please Choice') query.payment_type = payment_type;
  if (sub_tag && sub_tag !== 'Please Choice') query.sub_tag = sub_tag;
  if (user && mongoose.Types.ObjectId.isValid(user)) query.user = new mongoose.Types.ObjectId(user);
  if (keyword && keyword.trim()) {
    query.content = { $regex: escapeRegExp(keyword.trim()), $options: 'i' };
  }

  const finances = await Finance.find(query).sort(sortCriteria).limit(displayLimit)
    .populate('user')
    .populate({ path: 'group', populate: { path: 'createdBy' } });

  const count = await Finance.countDocuments(query);
  const currentUser = await FinanceUser.findById(req.user._id).populate('groups');

  // 支払種別/メンバー候補
  const group = await mongoose.model('Group').findById(activeGroupId).populate('members');
  const members = (group?.members || []).filter(member => isGroupServiceEnabled(member, activeGroupId, 'finance'));
  const memberIds = members.map(member => member._id);
  const rawPayItems = await PaymentItem.find({ group: activeGroupId, user: { $in: memberIds } }).populate('user').sort({ 'user.displayname': 1, display_order: 1 });
  const seenPay = new Set();
  const mergedPayCfs = ['Please Choice'];
  const groupedByUser = rawPayItems.reduce((acc, item) => {
    const uid = item.user?._id?.toString();
    if (!uid) return acc; if (!acc[uid]) acc[uid] = []; acc[uid].push(item); return acc;
  }, {});
  for (const uid of Object.keys(groupedByUser)) {
    const userItems = groupedByUser[uid]; userItems.sort((a,b)=>a.display_order-b.display_order);
    for (const it of userItems) { if (!seenPay.has(it.paymentItem)) { seenPay.add(it.paymentItem); mergedPayCfs.push(it.paymentItem); } }
  }

  // 候補リストを同様に用意
  const fiscalStartMonth = await getGroupFiscalStartMonth(activeGroupId);
  const yearForItems = getCurrentFiscalYear(fiscalStartMonth);
  await loadCfItems(req, yearForItems, fiscalStartMonth);
  const budgetItems = await Budget.find({ group: activeGroupId, year: String(yearForItems) });
  const ex_cfs = budgetItems.map(item => item.expense_item);
  const sub_tag_options = (await Finance.distinct('sub_tag', { group: new mongoose.Types.ObjectId(activeGroupId) }))
    .filter(v => v && v !== 'Please Choice')
    .sort();

  res.render('finance/search_results', {
    finances,
    count,
    page: 'search',
        sortOrder, displayLimit,
    currentUser,
    enableFilterBar: true,
    filters: {
      from: from || '', to: to || '',
      payment_type: (payment_type && payment_type !== 'Please Choice') ? payment_type : 'Please Choice',
      user: (user && mongoose.Types.ObjectId.isValid(user)) ? user : '',
      cf: cf || '', expense_item: expense_item || '',
      income_item: income_item || '',
      dedu_item: dedu_item || '',
      saving_item: saving_item || '',
      sub_tag: sub_tag || '',
      keyword: keyword || ''
    },
    pay_cfs: mergedPayCfs,
    paymentSearchOptions: buildPaymentSearchOptions(rawPayItems, mergedPayCfs, req.user._id),
    whos: members,
    la_cfs,
    ex_cfs,
    in_items,
    dedu_cfs,
    saving_cfs,
    sub_tag_options
  });
}));

//◎一覧(list.ejs)
router.get('/list', isLoggedIn, async (req, res) => {
  try {
    const activeGroupId = req.session.activeGroupId;
    if (!activeGroupId) {
      req.flash('error', 'アクティブなグループが選択されていません');
      return res.redirect('/login');
    }

    const objectId = typeof activeGroupId === 'string'
      ? new mongoose.Types.ObjectId(activeGroupId)
      : activeGroupId;

    // 並び順・件数
    const sortOrder = req.query.sortOrder || 'date';
    const limitParam = parseInt(req.query.limit, 10);
    const displayLimit = [20, 50, 100].includes(limitParam) ? limitParam : 20;
    // フィルタ（単一選択）
    const selectedCf = req.query.cf || '';
    const selectedCategory = req.query.category || '';
    const selectedPayment = req.query.payment_type || '';
    const selectedSubTag = req.query.sub_tag || '';
    const selectedKeyword = req.query.keyword || '';
    const selectedDateFrom = req.query.date_from || '';
    const selectedDateTo = req.query.date_to || '';
    const scope = req.query.scope === 'group' ? 'group' : 'user';
    const sortCriteria = sortOrder === 'update_date'
      ? { update_date: -1 }
      : { date: -1 };

    const baseCondition = scope === 'group'
      ? { group: objectId }
      : { group: objectId, user: req.user._id };
    const andConditions = [baseCondition];

    if (selectedCf) {
      andConditions.push({ cf: selectedCf });
    }
    if (selectedCategory) {
      andConditions.push({
        $or: [
          { expense_item: selectedCategory },
          { income_item: selectedCategory },
          { dedu_item: selectedCategory },
          { saving_item: selectedCategory }
        ]
      });
    }
    if (selectedPayment) {
      andConditions.push({ payment_type: selectedPayment });
    }
    if (selectedSubTag) {
      andConditions.push({ sub_tag: selectedSubTag });
    }
    if (selectedKeyword && selectedKeyword.trim()) {
      andConditions.push({ content: { $regex: escapeRegExp(selectedKeyword.trim()), $options: 'i' } });
    }
    if (selectedDateFrom || selectedDateTo) {
      const range = {};
      if (selectedDateFrom) {
        const from = new Date(selectedDateFrom);
        if (!Number.isNaN(from.getTime())) {
          range.$gte = new Date(from.getFullYear(), from.getMonth(), from.getDate(), 0, 0, 0, 0);
        }
      }
      if (selectedDateTo) {
        const to = new Date(selectedDateTo);
        if (!Number.isNaN(to.getTime())) {
          range.$lte = new Date(to.getFullYear(), to.getMonth(), to.getDate(), 23, 59, 59, 999);
        }
      }
      if (Object.keys(range).length > 0) {
        andConditions.push({ date: range });
      }
    }

    const query = andConditions.length > 1 ? { $and: andConditions } : baseCondition;

    // 新しい検索条件: groupとuserで絞り込み
    const finances = await Finance.find(query)
      .populate('user')
      .sort(sortCriteria)
      .limit(displayLimit);

    // Fallback: JSでソート（もしMongooseで正しくソートされない場合に備えて）
    // ただし、sortCriteriaで十分なため通常は不要
    // finances.sort((a, b) => {
    //   const dateA = a.update_date || a.entry_date;
    //   const dateB = b.update_date || b.entry_date;
    //   return dateB - dateA;
    // });

    const currentUser = await FinanceUser.findById(req.user._id).populate('groups');
    const count = (await Finance.find(query)).length;

    // ✅ 月間集計のための期間を取得
    const now = new Date();
    const year = now.getFullYear();
    const month = now.getMonth();

    const start = new Date(year, month, 1);
    const end = new Date(year, month + 1, 1);

    const thisMonthFinances = await Finance.find({
      group: objectId,
      date: { $gte: start, $lt: end }
    });

    // ✅ 集計
    let totalIncome = 0, totalExpense = 0, totalSaving = 0;
    for (let f of thisMonthFinances) {
      if (f.cf === '収入') totalIncome += f.amount;
      else if (f.cf === '貯蓄') totalSaving += f.amount;
      else if (f.cf === '支出' || f.cf === '控除') totalExpense += f.amount;
    }

    const balance = totalIncome - totalExpense - totalSaving;
    // リダイレクト復元用にクエリ付きURLを保存
    req.session.financeListReturn = req.originalUrl || '/finance/list';

    // フィルタ用オプション抽出
    const cfOptions = (await Finance.distinct('cf', baseCondition)).filter(v => v && v !== 'Please Choice');
    const categoryOptionsRaw = [
      ...(await Finance.distinct('income_item', baseCondition)),
      ...(await Finance.distinct('expense_item', baseCondition)),
      ...(await Finance.distinct('dedu_item', baseCondition)),
      ...(await Finance.distinct('saving_item', baseCondition))
    ];
    const categoryOptions = [...new Set(categoryOptionsRaw.filter(v => v && v !== 'Please Choice'))];
    const paymentOptions = (await Finance.distinct('payment_type', baseCondition)).filter(v => v && v !== 'Please Choice');
    const subTagOptions = (await Finance.distinct('sub_tag', baseCondition)).filter(v => v && v !== 'Please Choice');

    res.render('finance/list', {
      finances,
      count,
      currentUser,
      page: 'list',
      totalIncome,
      totalExpense,
      totalSaving,
      balance,
      sortOrder,
      displayLimit,
      selectedFilters: {
        cf: selectedCf,
        category: selectedCategory,
        payment: selectedPayment,
        sub_tag: selectedSubTag,
        keyword: selectedKeyword,
        date_from: selectedDateFrom,
        date_to: selectedDateTo,
        scope
      },
      filterOptions: {
        cfs: cfOptions,
        categories: categoryOptions,
        payments: paymentOptions,
        sub_tags: subTagOptions
      }
    });

  } catch (error) {
    console.error('一覧取得エラー:', error);
    res.status(500).send("サーバーエラーが発生しました");
  }
});

//◎詳細・編集(edit)画面の表示
router.get('/:id/edit', isLoggedIn, (req, res) => {
    const query = new URLSearchParams();
    if (req.query.modal === '1') query.set('modal', '1');
    const returnTo = sanitizeReturnPath(req.query.returnTo, '');
    if (returnTo) query.set('returnTo', returnTo);
    res.redirect(`/finance/${encodeURIComponent(req.params.id)}/compact?${query}`);
});

//◎複製
router.post('/:id/duplicate', isLoggedIn, catchAsync(async (req, res) => {
    try {
        req.flash('success', 'コピーしたものを元に新規にレコード作成します');
        const { id } = req.params;
        const originalFinance = await Finance.findById(id);

        if (!originalFinance) {
            return res.status(404).json({ message: "データが見つかりません" });
        }

        // _idを除いて新しいドキュメントを作成
        const { _id, ...newFinanceData } = originalFinance.toObject();
        // タグ情報と特定フィールドを複製時に引き継がない
        const duplicatedData = {
            ...newFinanceData,
            tags: [], // タグ情報を複製時に引き継がない
            income_item: '',
            expense_item: '',
            dedu_item: '',
            saving_item: '',
            amount: 0
        };
        const newFinance = new Finance(duplicatedData);

        if (newFinance.cf === 'Please Choice') newFinance.cf = '';
        if (newFinance.payment_type === 'Please Choice') newFinance.payment_type = '';
        if (newFinance.user === 'Please Choice') newFinance.user = '';
        if (newFinance.income_item === 'Please Choice') newFinance.income_item = '';
        if (newFinance.expense_item === 'Please Choice') newFinance.expense_item = '';
        if (newFinance.dedu_item === 'Please Choice') newFinance.dedu_item = '';

        const duplicateCloneQuery = buildDuplicateQuery(newFinance);
        const duplicateCloneEntry = await Finance.findOne(duplicateCloneQuery);
        if (duplicateCloneEntry && req.body.confirmDuplicate !== '1') {
            return res.redirect(`/finance/${duplicateCloneEntry._id}/edit?duplicateWarning=1`);
        }

        await newFinance.save();
        await logAction({ req, action: '複製', target: '家計簿' });
        res.redirect(`/finance/${newFinance._id}/edit?continueEntry=1`);
    } catch (error) {
        res.status(500).json({ message: "サーバーエラーが発生しました" });
    }
}));


//家計簿データの削除(delete)
router.delete('/:id', isLoggedIn, catchAsync(async (req, res) => {
    const { id } = req.params;
    const deletedFinance = await Finance.findByIdAndDelete(id);
    if (!deletedFinance) {
        req.flash('error', 'データが見つかりません');
        return res.redirect('/finance/list');
    }
    req.flash('success', '削除に成功しました');
    await logAction({ req, action: '削除', target: '家計簿' });
    res.redirect(getListRedirect(req));
}));

//その他のルート

// 予算到達率メール通知（毎時、当月実績で判定）
scheduleCron('0 * * * *', async (job) => {
  if (mongoose.connection.readyState !== 1) return;
  try {
    const today = new Date();
    const monthStart = new Date(today.getFullYear(), today.getMonth(), 1, 0, 0, 0, 0);
    const monthEnd = new Date(today.getFullYear(), today.getMonth() + 1, 0, 23, 59, 59, 999);
    const daysInMonth = monthEnd.getDate();
    const dayRate = Math.round((today.getDate() / daysInMonth) * 1000) / 10;
    const monthKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}`;

    const users = await FinanceUser.find({
      financeBudgetNoticeEnabled: true,
      isMail: { $ne: false }
    }).populate('groups');

    for (const user of users) {
      if (!user.email) continue;

      const thresholdsBase = Array.isArray(user.financeBudgetNoticeThresholds)
        ? user.financeBudgetNoticeThresholds
        : [50, 80, 90];
      const thresholds = Array.from(new Set(
        thresholdsBase
          .map(v => Number(v))
          .filter(v => Number.isInteger(v) && v >= 0 && v <= 100)
          .concat([100])
      ));

      const alertsByGroup = new Map();

      for (const group of user.groups || []) {
        const groupId = group._id;
        if (!isGroupServiceEnabled(user, groupId, 'finance')) continue;
        const noticeSetting = await FinanceBudgetNoticeSetting.findOne({ group: groupId });
        const noticeHour = Number.isInteger(noticeSetting?.noticeHour) ? noticeSetting.noticeHour : 8;
        if (getTokyoDateParts(today).hour !== noticeHour) continue;

        // 年度予算設定のアラート（年度開始月の1ヶ月前の1日）
        const fiscalStartMonth = normalizeFiscalStartMonth(group?.financeFiscalStartMonth);
        const alertMonth = fiscalStartMonth === 1 ? 12 : fiscalStartMonth - 1;
        if (today.getDate() === 1 && (today.getMonth() + 1) === alertMonth) {
          const nextFiscalYear = (getFiscalYearForDate(today, fiscalStartMonth) ?? today.getFullYear()) + 1;
          const lastAlertYear = Number.isInteger(noticeSetting?.lastFiscalAlertYear)
            ? noticeSetting.lastFiscalAlertYear
            : null;
          if (lastAlertYear !== nextFiscalYear) {
            const groupDoc = await Group.findById(groupId).populate('members').populate('createdBy');
            const recipientSet = new Set();
            (groupDoc?.members || []).forEach((m) => {
              if (m && m.email && m.isMail !== false && isGroupServiceEnabled(m, groupId, 'finance')) {
                recipientSet.add(m.email);
              }
            });
            if (groupDoc?.createdBy && groupDoc.createdBy.email && groupDoc.createdBy.isMail !== false) {
              if (isGroupServiceEnabled(groupDoc.createdBy, groupId, 'finance')) {
                recipientSet.add(groupDoc.createdBy.email);
              }
            }
            const recipients = Array.from(recipientSet);
            if (recipients.length > 0) {
              const baseUrl = process.env.NODE_ENV === 'production'
                ? process.env.BASE_URL
                : 'http://localhost:3000';
              const budgetUrl = `${baseUrl}/finance/budget`;
              const fiscalYearLabel = `${nextFiscalYear}年度`;
              await sendMail({
                to: recipients,
                subject: `【家計簿】${fiscalYearLabel}の予算設定のご案内`,
                templateName: 'fiscalBudgetSetupNotice',
                templateData: {
                  groupName: groupDoc?.group_name || 'グループ未設定',
                  fiscalYearLabel,
                  fiscalStartMonth,
                  budgetUrl
                }
              });
              await FinanceBudgetNoticeSetting.findOneAndUpdate(
                { group: groupId },
                { lastFiscalAlertYear: nextFiscalYear },
                { upsert: true, new: true }
              );
            }
          }
        }

        const fiscalYear = getFiscalYearForDate(today, fiscalStartMonth) ?? today.getFullYear();
        const budgets = await Budget.find({ group: groupId, year: String(fiscalYear) }).lean();
        if (!budgets || budgets.length === 0) continue;

        const totalBudget = budgets.reduce((sum, b) => sum + (Number(b.budget) || 0), 0);

        const expenseAgg = await Finance.aggregate([
          {
            $match: {
              group: groupId,
              cf: '支出',
              user: user._id,
              date: { $gte: monthStart, $lte: monthEnd }
            }
          },
          {
            $group: {
              _id: '$expense_item',
              total: { $sum: '$amount' }
            }
          }
        ]);
        const itemTotals = new Map(expenseAgg.map(r => [r._id || '未分類', Number(r.total) || 0]));
        const totalActual = Array.from(itemTotals.values()).reduce((sum, v) => sum + v, 0);

        const existingNotices = await FinanceBudgetNotice.find({
          user: user._id,
          group: groupId,
          month: monthKey
        }).lean();
        const existingSet = new Set(
          existingNotices.map(n => `${n.targetType}|${n.targetKey}|${n.threshold}`)
        );

        const groupAlerts = [];

        let totalRate = 0;
        if (totalBudget > 0) {
          totalRate = Math.round((totalActual / totalBudget) * 1000) / 10;
          thresholds.forEach(threshold => {
            const key = `total|TOTAL|${threshold}`;
            if (totalRate >= threshold && !existingSet.has(key)) {
              groupAlerts.push({
                targetLabel: '支出合計',
                threshold,
                actualRate: totalRate,
                budget: totalBudget,
                actual: totalActual,
                targetKey: 'TOTAL',
                targetType: 'total'
              });
            }
          });
        }

        budgets.forEach((b) => {
          const budgetValue = Number(b.budget) || 0;
          if (budgetValue <= 0) return;
          const itemName = b.expense_item || '未分類';
          const actualValue = itemTotals.get(itemName) || 0;
          const itemRate = Math.round((actualValue / budgetValue) * 1000) / 10;
          const satisfied = thresholds.filter(t => itemRate >= t);
          if (satisfied.length === 0) return;
          const threshold = Math.max(...satisfied);
          const key = `item|${itemName}|${threshold}`;
          if (!existingSet.has(key)) {
            groupAlerts.push({
              targetLabel: itemName,
              threshold,
              actualRate: itemRate,
              budget: budgetValue,
              actual: actualValue,
              targetKey: itemName,
              targetType: 'item',
              over: true
            });
          }
        });

        if (groupAlerts.length === 0) continue;

        const groupName = group.group_name || 'グループ未設定';
        alertsByGroup.set(groupId.toString(), { groupName, alerts: groupAlerts, totalRate });

        const insertDocs = groupAlerts.map(a => ({
          user: user._id,
          group: groupId,
          month: monthKey,
          targetType: a.targetType,
          targetKey: a.targetKey,
          threshold: a.threshold
        }));
        if (insertDocs.length > 0) {
          try {
            await FinanceBudgetNotice.insertMany(insertDocs, { ordered: false });
          } catch (err) {
            // unique制約の重複は無視
          }
        }
      }

      if (alertsByGroup.size === 0) continue;

      const baseUrl = process.env.NODE_ENV === 'production' ? process.env.BASE_URL : 'http://localhost:3000';
      await sendMail({
        to: user.email,
        subject: `【家計簿】予算の到達状況（${monthKey}）`,
        templateName: 'budgetNotice',
        templateData: {
          name: user.displayname || user.username,
          month: monthKey,
          dayRate,
          groups: Array.from(alertsByGroup.values()),
          budgetUrl: `${baseUrl}/finance/budget`
        }
      });
      job.count('送信');
    }
  } catch (error) {
    job.fail(error);
  }
}, {
  name: '予算到達率メール通知',
  timezone: 'Asia/Tokyo',
  noOverlap: true
});

// 前日の家計簿入力サマリー（設定時刻内の再試行と重複送信防止のため10分ごとに確認）
scheduleCron('*/10 * * * *', async (job) => {
  // MongoDB unavailable during local/test startup should not leave a job
  // waiting through the driver's long server selection timeout every 10 min.
  if (mongoose.connection.readyState !== 1) return;
  try {
    const { summaryDate, sentCount, failedCount } = await sendFinanceDailySummaries();
    job.count('送信', sentCount);
    if (failedCount > 0) {
      job.warn(`${summaryDate}分の送信失敗`, `${failedCount}件（詳細はサーバーのコンソールログ）`);
    }
  } catch (error) {
    job.fail(error);
  }
}, {
  name: '家計簿入力サマリー送信',
  timezone: 'Asia/Tokyo',
  noOverlap: true
});


// 前月の締め完了（ユーザーがボタンで完了）
router.post('/month-close/complete', isLoggedIn, async (req, res) => {
  try {
    const groupId = req.session.activeGroupId;
    if (!groupId) {
      req.flash('error', 'アクティブなグループが選択されていません');
      return res.redirect('/finance/top');
    }

    const now = new Date();
    const { monthKey, monthLabel, start, end, year } = getPreviousMonthMeta(now);

    await FinanceCloseStatus.findOneAndUpdate(
      { user: req.user._id, group: groupId, month: monthKey },
      { completed: true, completedAt: now },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    const group = await Group.findById(groupId).populate('members').populate('createdBy');
    if (!group) {
      req.flash('error', 'グループ情報が見つかりませんでした');
      return res.redirect(req.body.redirectTo || '/finance/top');
    }

    const normalizeId = (value) => {
      if (!value) return null;
      if (typeof value === 'string') return value;
      if (value._id) return value._id.toString();
      return null;
    };
    const memberIds = new Set(
      (group.members || [])
        .filter(m => isGroupServiceEnabled(m, groupId, 'finance'))
        .map(m => normalizeId(m))
        .filter(Boolean)
    );
    if (isGroupServiceEnabled(group.createdBy, groupId, 'finance')) {
      const createdById = normalizeId(group.createdBy);
      if (createdById) {
        memberIds.add(createdById);
      }
    }
    const memberIdList = Array.from(memberIds)
      .filter(id => mongoose.Types.ObjectId.isValid(id))
      .map(id => new mongoose.Types.ObjectId(id));

    const completedCount = await FinanceCloseStatus.countDocuments({
      group: groupId,
      month: monthKey,
      completed: true,
      user: { $in: memberIdList }
    });

    if (completedCount === memberIdList.length && memberIdList.length > 0) {
      const existingClose = await FinanceCloseGroup.findOne({ group: groupId, month: monthKey });
      let shouldNotify = false;
      if (!existingClose || !existingClose.closed) {
        await FinanceCloseGroup.findOneAndUpdate(
          { group: groupId, month: monthKey },
          { closed: true, closedAt: now },
          { upsert: true, new: true, setDefaultsOnInsert: true }
        );
        shouldNotify = true;
      } else if (!existingClose.notifiedAt) {
        shouldNotify = true;
      }

      if (shouldNotify) {
        const objectId = typeof groupId === 'string'
          ? new mongoose.Types.ObjectId(groupId)
          : groupId;

        const totalsAgg = await Finance.aggregate([
          {
            $match: {
              group: objectId,
              date: { $gte: start, $lte: end }
            }
          },
          {
            $group: {
              _id: '$cf',
              total: { $sum: '$amount' }
            }
          }
        ]);
        const totalsMap = new Map(totalsAgg.map(r => [r._id, Number(r.total) || 0]));
        const totals = {
          income: totalsMap.get('収入') || 0,
          deduction: totalsMap.get('控除') || 0,
          expense: totalsMap.get('支出') || 0,
          saving: totalsMap.get('貯蓄') || 0
        };
        totals.balance = totals.income - totals.expense - totals.saving - totals.deduction;

        const budgets = await Budget.find({ group: objectId, year }).lean();
        const expenseAgg = await Finance.aggregate([
          {
            $match: {
              group: objectId,
              cf: '支出',
              date: { $gte: start, $lte: end }
            }
          },
          {
            $group: {
              _id: '$expense_item',
              total: { $sum: '$amount' }
            }
          }
        ]);
        const actualMap = new Map(expenseAgg.map(r => [r._id || '未分類', Number(r.total) || 0]));

        const overItems = budgets
          .map((b) => {
            const budgetValue = Number(b.budget) || 0;
            if (budgetValue <= 0) return null;
            const name = b.expense_item || '未分類';
            const actual = actualMap.get(name) || 0;
            if (actual <= budgetValue) return null;
            const overAmount = actual - budgetValue;
            const overRate = Math.round((actual / budgetValue) * 1000) / 10;
            return {
              name,
              budget: budgetValue,
              actual,
              overAmount,
              overRate
            };
          })
          .filter(Boolean)
          .sort((a, b) => b.overAmount - a.overAmount);

        const recipientSet = new Set();
        (group.members || []).forEach((m) => {
          if (m && m.email && m.isMail !== false && isGroupServiceEnabled(m, groupId, 'finance')) {
            recipientSet.add(m.email);
          }
        });
        if (group.createdBy && group.createdBy.email && group.createdBy.isMail !== false) {
          if (isGroupServiceEnabled(group.createdBy, groupId, 'finance')) {
            recipientSet.add(group.createdBy.email);
          }
        }
        const recipients = Array.from(recipientSet);
        if (recipients.length > 0) {
          const baseUrl = process.env.NODE_ENV === 'production'
            ? process.env.BASE_URL
            : 'http://localhost:3000';
          const dashboardUrl = `${baseUrl}/export/dashboard/monthly-g?ym=${monthKey}`;
          await sendMail({
            to: recipients,
            subject: `【家計簿】${monthKey} 月度の家計簿登録完了`,
            templateName: 'financeCloseNotice',
            templateData: {
              name: req.user.displayname || req.user.username,
              month: monthLabel,
              groupName: group.group_name || 'グループ未設定',
              totals,
              overItems,
              dashboardUrl
            }
          });
          await FinanceCloseGroup.findOneAndUpdate(
            { group: groupId, month: monthKey },
            { notifiedAt: new Date() }
          );
        }
      }
    }

    req.flash('success', `${monthLabel}の入力完了を登録しました`);
    res.redirect(req.body.redirectTo || req.headers.referer || '/finance/top');
  } catch (err) {
    console.error('月度入力完了エラー:', err);
    req.flash('error', '入力完了の登録に失敗しました');
    res.redirect(req.body.redirectTo || req.headers.referer || '/finance/top');
  }
});

// 前月の締めを未完了に戻す（本人のみ）
router.post('/month-close/undo', isLoggedIn, async (req, res) => {
  try {
    const groupId = req.session.activeGroupId;
    if (!groupId) {
      req.flash('error', 'アクティブなグループが選択されていません');
      return res.redirect('/finance/top');
    }
    const now = new Date();
    const { monthKey, monthLabel } = getPreviousMonthMeta(now);

    await FinanceCloseStatus.findOneAndUpdate(
      { user: req.user._id, group: groupId, month: monthKey },
      { completed: false, completedAt: null },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    await FinanceCloseGroup.findOneAndUpdate(
      { group: groupId, month: monthKey },
      { closed: false },
      { new: true }
    );

    req.flash('success', `${monthLabel}の入力完了を未完了に戻しました`);
    res.redirect(req.body.redirectTo || req.headers.referer || '/finance/top');
  } catch (err) {
    console.error('月度入力完了の取り消しエラー:', err);
    req.flash('error', '未完了への戻しに失敗しました');
    res.redirect(req.body.redirectTo || req.headers.referer || '/finance/top');
  }
});

// 前年の締め完了（ユーザーがボタンで完了）
router.post('/year-close/complete', isLoggedIn, async (req, res) => {
  try {
    const groupId = req.session.activeGroupId;
    if (!groupId) {
      req.flash('error', 'アクティブなグループが選択されていません');
      return res.redirect('/finance/top');
    }

    const now = new Date();
    const fiscalStartMonth = await getGroupFiscalStartMonth(groupId);
    const { year, yearLabel, start, end } = getPreviousYearMeta(now, fiscalStartMonth);

    await FinanceCloseYearStatus.findOneAndUpdate(
      { user: req.user._id, group: groupId, year },
      { completed: true, completedAt: now },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    const group = await Group.findById(groupId).populate('members').populate('createdBy');
    if (!group) {
      req.flash('error', 'グループ情報が見つかりませんでした');
      return res.redirect(req.body.redirectTo || '/finance/top');
    }

    const normalizeId = (value) => {
      if (!value) return null;
      if (typeof value === 'string') return value;
      if (value._id) return value._id.toString();
      return null;
    };
    const memberIds = new Set(
      (group.members || [])
        .filter(m => isGroupServiceEnabled(m, groupId, 'finance'))
        .map(m => normalizeId(m))
        .filter(Boolean)
    );
    if (isGroupServiceEnabled(group.createdBy, groupId, 'finance')) {
      const createdById = normalizeId(group.createdBy);
      if (createdById) {
        memberIds.add(createdById);
      }
    }
    const memberIdList = Array.from(memberIds)
      .filter(id => mongoose.Types.ObjectId.isValid(id))
      .map(id => new mongoose.Types.ObjectId(id));

    const completedCount = await FinanceCloseYearStatus.countDocuments({
      group: groupId,
      year,
      completed: true,
      user: { $in: memberIdList }
    });

    if (completedCount === memberIdList.length && memberIdList.length > 0) {
      const existingClose = await FinanceCloseYearGroup.findOne({ group: groupId, year });
      let shouldNotify = false;
      if (!existingClose || !existingClose.closed) {
        await FinanceCloseYearGroup.findOneAndUpdate(
          { group: groupId, year },
          { closed: true, closedAt: now },
          { upsert: true, new: true, setDefaultsOnInsert: true }
        );
        shouldNotify = true;
      } else if (!existingClose.notifiedAt) {
        shouldNotify = true;
      }

      if (shouldNotify) {
        const objectId = typeof groupId === 'string'
          ? new mongoose.Types.ObjectId(groupId)
          : groupId;

        const totalsAgg = await Finance.aggregate([
          {
            $match: {
              group: objectId,
              date: { $gte: start, $lte: end }
            }
          },
          {
            $group: {
              _id: '$cf',
              total: { $sum: '$amount' }
            }
          }
        ]);
        const totalsMap = new Map(totalsAgg.map(r => [r._id, Number(r.total) || 0]));
        const totals = {
          income: totalsMap.get('収入') || 0,
          deduction: totalsMap.get('控除') || 0,
          expense: totalsMap.get('支出') || 0,
          saving: totalsMap.get('貯蓄') || 0
        };
        totals.balance = totals.income - totals.expense - totals.saving - totals.deduction;

        const budgets = await Budget.find({ group: objectId, year: String(year) }).lean();
        const expenseAgg = await Finance.aggregate([
          {
            $match: {
              group: objectId,
              cf: '支出',
              date: { $gte: start, $lte: end }
            }
          },
          {
            $group: {
              _id: '$expense_item',
              total: { $sum: '$amount' }
            }
          }
        ]);
        const actualMap = new Map(expenseAgg.map(r => [r._id || '未分類', Number(r.total) || 0]));

        const overItems = budgets
          .map((b) => {
            const monthlyBudget = Number(b.budget) || 0;
            if (monthlyBudget <= 0) return null;
            const budgetValue = monthlyBudget * 12;
            const name = b.expense_item || '未分類';
            const actual = actualMap.get(name) || 0;
            if (actual <= budgetValue) return null;
            const overAmount = actual - budgetValue;
            const overRate = Math.round((actual / budgetValue) * 1000) / 10;
            return {
              name,
              budget: budgetValue,
              actual,
              overAmount,
              overRate
            };
          })
          .filter(Boolean)
          .sort((a, b) => b.overAmount - a.overAmount);

        const recipientSet = new Set();
        (group.members || []).forEach((m) => {
          if (m && m.email && m.isMail !== false && isGroupServiceEnabled(m, groupId, 'finance')) {
            recipientSet.add(m.email);
          }
        });
        if (group.createdBy && group.createdBy.email && group.createdBy.isMail !== false) {
          if (isGroupServiceEnabled(group.createdBy, groupId, 'finance')) {
            recipientSet.add(group.createdBy.email);
          }
        }
        const recipients = Array.from(recipientSet);
        if (recipients.length > 0) {
          const baseUrl = process.env.NODE_ENV === 'production'
            ? process.env.BASE_URL
            : 'http://localhost:3000';
          const dashboardUrl = `${baseUrl}/export/dashboard/yearly-g?year=${year}`;
          await sendMail({
            to: recipients,
            subject: `【家計簿】${yearLabel}の家計簿登録完了`,
            templateName: 'financeYearCloseNotice',
            templateData: {
              name: req.user.displayname || req.user.username,
              yearLabel,
              groupName: group.group_name || 'グループ未設定',
              totals,
              overItems,
              dashboardUrl
            }
          });
          await FinanceCloseYearGroup.findOneAndUpdate(
            { group: groupId, year },
            { notifiedAt: new Date() }
          );
        }
      }
    }

    req.flash('success', `${yearLabel}の入力完了を登録しました`);
    res.redirect(req.body.redirectTo || req.headers.referer || '/finance/top');
  } catch (err) {
    console.error('年度入力完了エラー:', err);
    req.flash('error', '入力完了の登録に失敗しました');
    res.redirect(req.body.redirectTo || req.headers.referer || '/finance/top');
  }
});

// 前年の締めを未完了に戻す（本人のみ）
router.post('/year-close/undo', isLoggedIn, async (req, res) => {
  try {
    const groupId = req.session.activeGroupId;
    if (!groupId) {
      req.flash('error', 'アクティブなグループが選択されていません');
      return res.redirect('/finance/top');
    }
    const now = new Date();
    const fiscalStartMonth = await getGroupFiscalStartMonth(groupId);
    const { year, yearLabel } = getPreviousYearMeta(now, fiscalStartMonth);

    await FinanceCloseYearStatus.findOneAndUpdate(
      { user: req.user._id, group: groupId, year },
      { completed: false, completedAt: null },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    await FinanceCloseYearGroup.findOneAndUpdate(
      { group: groupId, year },
      { closed: false },
      { new: true }
    );

    req.flash('success', `${yearLabel}の入力完了を未完了に戻しました`);
    res.redirect(req.body.redirectTo || req.headers.referer || '/finance/top');
  } catch (err) {
    console.error('年度入力完了の取り消しエラー:', err);
    req.flash('error', '未完了への戻しに失敗しました');
    res.redirect(req.body.redirectTo || req.headers.referer || '/finance/top');
  }
});

const resolveBudgetYear = (value, fallbackYear) => {
  const raw = String(value || '').trim();
  if (/^\d{4}$/.test(raw)) return raw;
  return String(fallbackYear);
};

const buildDefaultBudgetRows = (names = [], keyField = 'item') => (
  names.map((name, index) => ({
    display_order: index + 1,
    [keyField]: name,
    budget: 0
  }))
);

const sanitizeBudgetRow = (row, keyField) => {
  const rawKey = row?.[keyField];
  const key = String(rawKey || '').trim();
  if (!key) return null;
  return {
    display_order: Number.isFinite(Number(row?.display_order)) ? Number(row.display_order) : 9999,
    [keyField]: key,
    budget: Number(row?.budget) || 0
  };
};

const sanitizeBudgetRowsForForm = (rows = [], keyField) => (
  rows
    .map((row, index) => {
      const normalized = sanitizeBudgetRow(row, keyField);
      if (!normalized) return null;
      return {
        ...normalized,
        display_order: normalized.display_order < 9999 ? normalized.display_order : index + 1
      };
    })
    .filter(Boolean)
);

const normalizeBudgetLaCf = (value) => {
  const raw = String(value || '').trim();
  if (raw === '収入項目' || raw === 'income') return '収入項目';
  if (raw === '控除項目' || raw === 'deduction') return '控除項目';
  if (raw === '貯蓄項目' || raw === 'saving') return '貯蓄項目';
  return '';
};

const getFinanceBudgetMembers = async (groupId) => {
  const groupDoc = await Group.findById(groupId)
    .populate('members', 'displayname username servicesByGroup')
    .populate('createdBy', 'displayname username servicesByGroup');
  if (!groupDoc) return { groupDoc: null, members: [] };

  const memberMap = new Map();
  const pushMember = (member) => {
    if (!member) return;
    if (!isGroupServiceEnabled(member, groupId, 'finance')) return;
    const id = normalizeIdString(member._id || member);
    if (!id || memberMap.has(id)) return;
    memberMap.set(id, {
      id,
      name: member.displayname || member.username || '未設定'
    });
  };

  (groupDoc.members || []).forEach(pushMember);
  pushMember(groupDoc.createdBy);

  const members = Array.from(memberMap.values()).sort((a, b) => a.name.localeCompare(b.name, 'ja'));
  return { groupDoc, members };
};

const seedPersonalBudgetsIfMissing = async ({ groupId, year, members = [] }) => {
  const yearStr = String(year);
  if (!groupId || members.length === 0) return false;

  const [expenseExists, itemExists] = await Promise.all([
    PersonalBudget.exists({ group: groupId, year: yearStr }),
    PersonalItem.exists({ group: groupId, year: yearStr })
  ]);
  if (expenseExists || itemExists) return false;

  const [groupExpenseRows, groupItemRowsForYear] = await Promise.all([
    Budget.find({ group: groupId, year: yearStr }).sort({ display_order: 1 }).lean(),
    Items.find({
      group: groupId,
      year: yearStr,
      la_cf: { $in: ['収入項目', '控除項目', '貯蓄項目', 'income', 'deduction', 'saving'] }
    }).sort({ la_cf: 1, display_order: 1 }).lean()
  ]);

  let groupItemRows = groupItemRowsForYear;
  if (groupItemRows.length === 0) {
    groupItemRows = await Items.find({
      group: groupId,
      year: { $exists: false },
      la_cf: { $in: ['収入項目', '控除項目', '貯蓄項目', 'income', 'deduction', 'saving'] }
    }).sort({ la_cf: 1, display_order: 1 }).lean();
  }

  if (groupExpenseRows.length === 0 && groupItemRows.length === 0) {
    return false;
  }

  const now = new Date();
  const firstMemberId = members[0]?.id;
  if (!firstMemberId) return false;

  const expenseSeeds = [];
  const itemSeeds = [];

  members.forEach((member) => {
    const isFirstMember = member.id === firstMemberId;
    groupExpenseRows.forEach((row, index) => {
      const normalized = sanitizeBudgetRow(row, 'expense_item');
      if (!normalized) return;
      expenseSeeds.push({
        display_order: normalized.display_order < 9999 ? normalized.display_order : index + 1,
        year: yearStr,
        expense_item: normalized.expense_item,
        budget: isFirstMember ? normalized.budget : 0,
        group: groupId,
        user: member.id,
        entry_date: now,
        update_date: now
      });
    });

    groupItemRows.forEach((row, index) => {
      const normalized = sanitizeBudgetRow(row, 'item');
      const normalizedLaCf = normalizeBudgetLaCf(row?.la_cf);
      if (!normalized || !normalizedLaCf) return;
      itemSeeds.push({
        display_order: normalized.display_order < 9999 ? normalized.display_order : index + 1,
        la_cf: normalizedLaCf,
        item: normalized.item,
        year: yearStr,
        budget: isFirstMember ? normalized.budget : 0,
        group: groupId,
        user: member.id,
        entry_date: now,
        update_date: now
      });
    });
  });

  if (expenseSeeds.length > 0) {
    await PersonalBudget.insertMany(expenseSeeds);
  }
  if (itemSeeds.length > 0) {
    await PersonalItem.insertMany(itemSeeds);
  }

  return expenseSeeds.length > 0 || itemSeeds.length > 0;
};

const aggregateRowsForGroup = (rows = [], keyField, laCf = null) => {
  const map = new Map();
  rows.forEach((row) => {
    if (laCf && String(row?.la_cf || '') !== laCf) return;
    const normalized = sanitizeBudgetRow(row, keyField);
    if (!normalized) return;
    const key = normalized[keyField];
    const current = map.get(key);
    if (!current) {
      map.set(key, {
        item: key,
        display_order: normalized.display_order,
        budget: normalized.budget
      });
      return;
    }
    current.display_order = Math.min(current.display_order, normalized.display_order);
    current.budget += normalized.budget;
  });

  return Array.from(map.values())
    .sort((a, b) => {
      if (a.display_order !== b.display_order) return a.display_order - b.display_order;
      return a.item.localeCompare(b.item, 'ja');
    })
    .map((row, index) => ({
      ...row,
      display_order: Number.isFinite(row.display_order) && row.display_order < 9999
        ? row.display_order
        : index + 1
    }));
};

const aggregatePersonalBudgetsToGroup = async ({ groupId, year }) => {
  const yearStr = String(year);
  const { members } = await getFinanceBudgetMembers(groupId);
  const memberObjectIds = members
    .map((m) => m.id)
    .filter((id) => mongoose.Types.ObjectId.isValid(id))
    .map((id) => new mongoose.Types.ObjectId(id));

  const personalExpenseQuery = { group: groupId, year: yearStr };
  const personalItemQuery = { group: groupId, year: yearStr };
  if (memberObjectIds.length > 0) {
    personalExpenseQuery.user = { $in: memberObjectIds };
    personalItemQuery.user = { $in: memberObjectIds };
  } else {
    personalExpenseQuery.user = { $in: [] };
    personalItemQuery.user = { $in: [] };
  }

  const [personalExpenseRows, personalItemRows] = await Promise.all([
    PersonalBudget.find(personalExpenseQuery).lean(),
    PersonalItem.find(personalItemQuery).lean()
  ]);

  const now = new Date();
  const expenseRows = aggregateRowsForGroup(personalExpenseRows, 'expense_item').map((row, index) => ({
    display_order: row.display_order || index + 1,
    group: groupId,
    year: yearStr,
    expense_item: row.item,
    budget: Number(row.budget) || 0,
    entry_date: now,
    update_date: now
  }));

  const allowedLaCf = new Set(['収入項目', '控除項目', '貯蓄項目']);
  const itemMap = new Map();
  personalItemRows.forEach((doc) => {
    const la_cf = String(doc?.la_cf || '').trim();
    if (!allowedLaCf.has(la_cf)) return;
    const normalized = sanitizeBudgetRow(doc, 'item');
    if (!normalized) return;
    const key = `${la_cf}::${normalized.item}`;
    const current = itemMap.get(key);
    if (!current) {
      itemMap.set(key, {
        la_cf,
        item: normalized.item,
        display_order: normalized.display_order,
        budget: normalized.budget
      });
      return;
    }
    current.display_order = Math.min(current.display_order, normalized.display_order);
    current.budget += normalized.budget;
  });

  const itemRows = Array.from(itemMap.values())
    .sort((a, b) => {
      if (a.la_cf !== b.la_cf) return a.la_cf.localeCompare(b.la_cf, 'ja');
      if (a.display_order !== b.display_order) return a.display_order - b.display_order;
      return a.item.localeCompare(b.item, 'ja');
    })
    .map((row, index) => ({
      display_order: Number.isFinite(row.display_order) && row.display_order < 9999
        ? row.display_order
        : index + 1,
      group: groupId,
      year: yearStr,
      la_cf: row.la_cf,
      item: row.item,
      budget: Number(row.budget) || 0,
      entry_date: now,
      update_date: now
    }));

  await Budget.deleteMany({ group: groupId, year: yearStr });
  if (expenseRows.length > 0) {
    await Budget.insertMany(expenseRows);
  }

  await Items.deleteMany({
    group: groupId,
    year: yearStr,
    la_cf: { $in: ['収入項目', '控除項目', '貯蓄項目', 'income', 'deduction', 'saving'] }
  });
  if (itemRows.length > 0) {
    await Items.insertMany(itemRows);
  }
};

const buildMemberBreakdownRows = ({ docs = [], members = [], keyField, laCf = null }) => {
  const memberIds = members.map((member) => member.id);
  const memberSet = new Set(memberIds);
  const map = new Map();

  docs.forEach((doc) => {
    if (laCf && String(doc?.la_cf || '') !== laCf) return;
    const normalized = sanitizeBudgetRow(doc, keyField);
    if (!normalized) return;
    const userId = normalizeIdString(doc?.user);
    if (!userId || !memberSet.has(userId)) return;

    const key = normalized[keyField];
    let row = map.get(key);
    if (!row) {
      row = {
        item: key,
        total: 0,
        display_order: normalized.display_order,
        memberBudgets: {}
      };
      memberIds.forEach((id) => {
        row.memberBudgets[id] = 0;
      });
      map.set(key, row);
    }

    row.display_order = Math.min(row.display_order, normalized.display_order);
    row.total += normalized.budget;
    row.memberBudgets[userId] = (row.memberBudgets[userId] || 0) + normalized.budget;
  });

  return Array.from(map.values()).sort((a, b) => {
    if (a.display_order !== b.display_order) return a.display_order - b.display_order;
    return a.item.localeCompare(b.item, 'ja');
  });
};

const buildGroupOnlyRows = ({ docs = [], keyField, laCf = null }) => {
  const rows = aggregateRowsForGroup(docs, keyField, laCf);
  return rows.map((row) => ({
    item: row.item,
    total: row.budget,
    display_order: row.display_order,
    memberBudgets: {}
  }));
};

// グループ共通の予算項目（支出・収入・控除。年度ごと）を読む。
// 保存前の年度は、これまでの予算（支出予算・収入/控除項目・上位カテゴリー設定）から作る（この時点では保存しない）。
const sortByOrder = (rows = []) => [...rows].sort((a, b) => a.display_order - b.display_order);
const MASTER_ITEM_LA_CFS = ['収入項目', '控除項目', '貯蓄項目'];
const loadBudgetMaster = async (groupId, year) => {
  const yearStr = String(year);
  const [saved, budgetRows, itemRows, categoryGroups] = await Promise.all([
    FinanceBudgetMaster.findOne({ group: groupId, year: yearStr }).lean(),
    Budget.find({ group: groupId, year: yearStr }).sort({ display_order: 1 }).lean(),
    Items.find({ group: groupId, year: yearStr, la_cf: { $in: MASTER_ITEM_LA_CFS } }).sort({ display_order: 1 }).lean(),
    FinanceItemCategoryGroup.find({ group: groupId, year: yearStr, target_type: '支出項目' }).sort({ display_order: 1 }).lean()
  ]);
  const legacy = buildMasterFromLegacy({ budgetRows, categoryGroups, itemRows });
  if (saved) {
    return {
      saved: true,
      source: 'saved',
      use_categories: saved.use_categories === true,
      template_name: saved.template_name || '',
      updatedAt: saved.updatedAt || null,
      items: sortByOrder(saved.items),
      // 収入・控除を項目化する前に保存した年度は、これまでの収入・控除項目を使う
      income_items: saved.income_items?.length ? sortByOrder(saved.income_items) : legacy.income_items,
      deduction_items: saved.deduction_items?.length ? sortByOrder(saved.deduction_items) : legacy.deduction_items,
      saving_items: saved.saving_items?.length ? sortByOrder(saved.saving_items) : legacy.saving_items
    };
  }
  if (budgetRows.length > 0 || itemRows.length > 0) {
    return { saved: false, source: 'legacy', template_name: '', updatedAt: null, ...legacy };
  }
  return { saved: false, source: 'empty', template_name: '', updatedAt: null, use_categories: false, items: [], income_items: [], deduction_items: [], saving_items: [] };
};

const hasMasterItems = (master) => Boolean(master)
  && (master.items.length + master.income_items.length + master.deduction_items.length + master.saving_items.length) > 0;

// 前年度の予算項目（「前年度から引き継ぐ」用）
const loadPreviousYearMaster = async (groupId, year) => {
  if (!/^\d{4}$/.test(String(year))) return null;
  const previousYear = String(Number(year) - 1);
  const previous = await loadBudgetMaster(groupId, previousYear);
  return hasMasterItems(previous) ? { ...previous, year: previousYear } : null;
};

// 区分ごとの、家計簿明細・定期入力での項目名の欄
const LA_CF_FINANCE_FIELD = {
  '支出項目': 'expense_item',
  '収入項目': 'income_item',
  '控除項目': 'dedu_item',
  '貯蓄項目': 'saving_item'
};

const monthKeysBetween = (start, end) => {
  const keys = [];
  const cursor = new Date(start.getFullYear(), start.getMonth(), 1);
  while (cursor < end) {
    keys.push(`${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, '0')}`);
    cursor.setMonth(cursor.getMonth() + 1);
  }
  return keys;
};

// その年度の明細で使われている項目と件数
const countItemUsageInYear = async ({ groupId, laCf, names, start, end }) => {
  const field = LA_CF_FINANCE_FIELD[laCf];
  if (!field || names.length === 0) return new Map();
  const rows = await Finance.aggregate([
    { $match: { group: new mongoose.Types.ObjectId(String(groupId)), date: { $gte: start, $lt: end }, [field]: { $in: names } } },
    { $group: { _id: `$${field}`, count: { $sum: 1 } } }
  ]);
  return new Map(rows.map(row => [row._id, row.count]));
};

// 年度途中に項目名を変えたとき、その年度に登録済みのデータも新しい名前にそろえる
//  家計簿明細（とレシート明細の予算項目）・予算到達メールの送信記録・上位カテゴリー設定・定期入力・AI の分類対応表
const renameItemsInYearData = async ({ groupId, year, laCf, renamed, start, end }) => {
  const field = LA_CF_FINANCE_FIELD[laCf];
  const result = { entries: 0, regularEntries: 0 };
  if (!field || renamed.length === 0) return result;
  const groupObjectId = new mongoose.Types.ObjectId(String(groupId));
  const inYear = { group: groupObjectId, date: { $gte: start, $lt: end } };
  const months = monthKeysBetween(start, end);
  for (const { from, to } of renamed) {
    const updated = await Finance.updateMany({ ...inYear, [field]: from }, { $set: { [field]: to } });
    result.entries += updated.modifiedCount || 0;
    const regular = await RegularEntry.updateMany({ group: groupObjectId, [field]: from }, { $set: { [field]: to } });
    result.regularEntries += regular.modifiedCount || 0;
    await FinanceItemCategoryGroup.updateMany(
      { group: groupObjectId, year: String(year), target_type: laCf, item_names: from },
      { $set: { 'item_names.$': to } }
    );
    if (laCf === '支出項目') {
      await Finance.updateMany(
        { ...inYear, 'tags.category': from },
        { $set: { 'tags.$[tag].category': to } },
        { arrayFilters: [{ 'tag.category': from }] }
      );
      await FinanceBudgetNotice.updateMany(
        { group: groupObjectId, month: { $in: months }, targetType: 'item', targetKey: from },
        { $set: { targetKey: to } }
      );
    }
  }
  if (laCf === '支出項目') {
    const mappingDoc = await CategoryMapping.findOne({ group: groupObjectId });
    if (mappingDoc?.mapping) {
      let changed = false;
      renamed.forEach(({ from, to }) => {
        mappingDoc.mapping.forEach((value, key) => {
          if (value === from) { mappingDoc.mapping.set(key, to); changed = true; }
        });
      });
      if (changed) {
        mappingDoc.updatedAt = new Date();
        await mappingDoc.save();
      }
    }
  }
  return result;
};

// その年度の明細がすでにあれば「運用中」。運用中の年度は予算項目を変えられない（予算額は変えられる）
const getBudgetYearLock = async (groupId, year) => {
  const fiscalStartMonth = await getGroupFiscalStartMonth(groupId);
  const { start, end } = getFiscalYearRange(Number(year), fiscalStartMonth);
  const entry = await Finance.findOne({ group: groupId, date: { $gte: start, $lt: end } }).select('_id').lean();
  return { locked: Boolean(entry), start, end };
};

const fetchBudgetTemplateOptions = async () => {
  const templates = await BudgetTemplate.find({ published: true })
    .sort({ display_order: 1, createdAt: 1 })
    .lean();
  return toTemplateOptions(templates);
};

// 上位カテゴリーを使う年度は、支出区分の上位カテゴリー設定を支出項目の設定から作り直す（月次表示の設定は名前で引き継ぐ）
const syncExpenseCategoryGroupsFromMaster = async ({ groupId, year, items }) => {
  const yearStr = String(year);
  const existing = await FinanceItemCategoryGroup.find({ group: groupId, year: yearStr, target_type: '支出項目' }).lean();
  const monthlyByName = new Map(existing.map(row => [row.name, row.show_in_monthly_calendar === true]));
  const now = new Date();
  const rows = buildCategoryGroupsFromMaster(items).map(row => ({
    ...row,
    target_type: '支出項目',
    show_in_monthly_calendar: monthlyByName.get(row.name) === true,
    group: groupId,
    year: yearStr,
    entry_date: now,
    update_date: now
  }));
  await FinanceItemCategoryGroup.deleteMany({ group: groupId, year: yearStr, target_type: '支出項目' });
  if (rows.length > 0) {
    await FinanceItemCategoryGroup.insertMany(rows);
  }
};

// 予算項目の変更をメンバーの個人予算に反映する
//  名前の変更 → 予算額ごと引き継ぐ / 削除 → 個人予算から外す / 追加 → 予算を設定済みのメンバーに 0 円で追加
//  この年度のその区分の個人予算がまだ誰にもない場合は、全メンバーに全項目を 0 円で登録する（入力画面に項目が出るように）
const applyListChangesToPersonal = async ({ Model, keyField, baseFilter, extraFields = {}, items, changes, memberIds = [] }) => {
  for (const { from, to } of changes.renamed) {
    await Model.updateMany({ ...baseFilter, [keyField]: from }, { $set: { [keyField]: to } });
  }
  if (changes.removed.length > 0) {
    await Model.deleteMany({ ...baseFilter, [keyField]: { $in: changes.removed } });
  }
  const existingUserIds = await Model.distinct('user', baseFilter);
  const isFirstSetup = existingUserIds.length === 0;
  const targetItems = isFirstSetup ? items.map(row => row.item) : changes.added;
  const targetUserIds = isFirstSetup ? memberIds : existingUserIds;
  if (targetItems.length > 0 && targetUserIds.length > 0) {
    const now = new Date();
    const orderByName = new Map(items.map(row => [row.item, row.display_order]));
    const docs = [];
    targetUserIds.forEach((userId) => {
      targetItems.forEach((item) => {
        docs.push({
          ...baseFilter,
          ...extraFields,
          display_order: orderByName.get(item) || 9999,
          [keyField]: item,
          budget: 0,
          user: userId,
          entry_date: now,
          update_date: now
        });
      });
    });
    await Model.insertMany(docs);
  }
  if (items.length > 0) {
    await Model.bulkWrite(items.map(row => ({
      updateMany: {
        filter: { ...baseFilter, [keyField]: row.item },
        update: { $set: { display_order: row.display_order } }
      }
    })));
  }
};

const applyBudgetMasterChangesToPersonal = async ({ groupId, year, lists, memberIds }) => {
  const yearStr = String(year);
  await applyListChangesToPersonal({
    Model: PersonalBudget,
    keyField: 'expense_item',
    baseFilter: { group: groupId, year: yearStr },
    items: lists.expense.items,
    changes: lists.expense.changes,
    memberIds
  });
  for (const [laCf, list] of [['収入項目', lists.income], ['控除項目', lists.deduction], ['貯蓄項目', lists.saving]]) {
    await applyListChangesToPersonal({
      Model: PersonalItem,
      keyField: 'item',
      baseFilter: { group: groupId, year: yearStr, la_cf: laCf },
      items: list.items,
      changes: list.changes,
      memberIds
    });
  }
};

const CATEGORY_GROUP_TYPES = ['収入項目', '支出項目', '控除項目', '貯蓄項目'];

const normalizeCategoryGroupType = (value) => {
  const raw = String(value || '').trim();
  return CATEGORY_GROUP_TYPES.includes(raw) ? raw : '';
};

const uniqueOrderedStrings = (values = []) => {
  const seen = new Set();
  const ordered = [];
  values.forEach((value) => {
    const text = String(value || '').trim();
    if (!text || seen.has(text)) return;
    seen.add(text);
    ordered.push(text);
  });
  return ordered;
};

const fetchCategoryGroupItemOptions = async (groupId, year) => {
  const yearStr = String(year);
  let [expenseRows, itemRows] = await Promise.all([
    Budget.find({ group: groupId, year: yearStr }).sort({ display_order: 1 }).lean(),
    Items.find({
      group: groupId,
      year: yearStr,
      la_cf: { $in: ['収入項目', '控除項目', '貯蓄項目'] }
    }).sort({ la_cf: 1, display_order: 1 }).lean()
  ]);
  if (expenseRows.length === 0) {
    expenseRows = await Budget.find({ group: groupId, year: { $exists: false } }).sort({ display_order: 1 }).lean();
  }
  if (itemRows.length === 0) {
    itemRows = await Items.find({
      group: groupId,
      year: { $exists: false },
      la_cf: { $in: ['収入項目', '控除項目', '貯蓄項目'] }
    }).sort({ la_cf: 1, display_order: 1 }).lean();
  }

  const incomeOptions = uniqueOrderedStrings(itemRows.filter((row) => row.la_cf === '収入項目').map((row) => row.item));
  const expenseOptions = uniqueOrderedStrings(expenseRows.map((row) => row.expense_item));
  const deductionOptions = uniqueOrderedStrings(itemRows.filter((row) => row.la_cf === '控除項目').map((row) => row.item));
  const savingOptions = uniqueOrderedStrings(itemRows.filter((row) => row.la_cf === '貯蓄項目').map((row) => row.item));

  return {
    '収入項目': incomeOptions.length ? incomeOptions : defaultInItems.slice(1),
    '支出項目': expenseOptions.length ? expenseOptions : ex_cfs,
    '控除項目': deductionOptions.length ? deductionOptions : defaultDeduCfs.slice(1),
    '貯蓄項目': savingOptions.length ? savingOptions : defaultSavingCfs.slice(1)
  };
};

const normalizeCategoryGroupRows = (rowsInput) => {
  const rows = Array.isArray(rowsInput) ? rowsInput : Object.values(rowsInput || {});
  return rows
    .map((row, index) => {
      const targetType = normalizeCategoryGroupType(row?.target_type);
      const name = String(row?.name || '').trim();
      if (!targetType || !name) return null;
      const rawItemNames = Array.isArray(row?.item_names)
        ? row.item_names
        : (row?.item_names ? [row.item_names] : []);
      return {
        display_order: index + 1,
        target_type: targetType,
        name,
        item_names: uniqueOrderedStrings(rawItemNames),
        show_in_monthly_calendar: row?.show_in_monthly_calendar === 'on'
          || row?.show_in_monthly_calendar === 'true'
          || row?.show_in_monthly_calendar === true
      };
    })
    .filter(Boolean);
};

//予算関連ルート
//予算設定のトップ画面表示
router.get('/budget', isLoggedIn, async (req, res) => {
  const activeGroupId = req.session.activeGroupId;
  if (!activeGroupId) {
    req.flash('error', 'アクティブなグループが選択されていません');
    return res.redirect('/group_list');
  }

  const fiscalStartMonth = await getGroupFiscalStartMonth(activeGroupId);
  const selectedYear = resolveBudgetYear(req.query.year, getCurrentFiscalYear(fiscalStartMonth));
  const [{ groupDoc, members }, matometeSetting, noticeSetting, categoryGroupItemOptions, allCategoryGroups, budgetMaster] = await Promise.all([
    getFinanceBudgetMembers(activeGroupId),
    MatometeSetting.findOne({ group: activeGroupId }),
    FinanceBudgetNoticeSetting.findOne({ group: activeGroupId }),
    fetchCategoryGroupItemOptions(activeGroupId, selectedYear),
    FinanceItemCategoryGroup.find({ group: activeGroupId, year: selectedYear })
      .sort({ target_type: 1, display_order: 1, name: 1 })
      .lean(),
    loadBudgetMaster(activeGroupId, selectedYear)
  ]);
  const budgetYearLock = await getBudgetYearLock(activeGroupId, selectedYear);
  // 上位カテゴリーを使う年度は、支出区分の上位カテゴリーを「支出項目の設定」で管理する
  const expenseCategoryManaged = budgetMaster.saved && budgetMaster.use_categories;
  const categoryGroups = expenseCategoryManaged
    ? allCategoryGroups.filter(row => row.target_type !== '支出項目')
    : allCategoryGroups;
  const managedExpenseCategoryGroups = expenseCategoryManaged
    ? allCategoryGroups.filter(row => row.target_type === '支出項目')
    : [];

  if (!groupDoc) {
    req.flash('error', 'グループ情報が見つかりません');
    return res.redirect('/group_list');
  }

  res.render('finance/budgetTop', {
    activeGroupId,
    selectedYear,
    members,
    groupName: groupDoc.group_name || 'グループ',
    page: 'budget',
    fiscalStartMonth,
    noticeSettings: {
      enabled: req.user?.financeBudgetNoticeEnabled !== false,
      thresholds: Array.isArray(req.user?.financeBudgetNoticeThresholds) && req.user.financeBudgetNoticeThresholds.length > 0
        ? req.user.financeBudgetNoticeThresholds
        : [50, 80, 90],
      matometeReminderDays: Number.isInteger(matometeSetting?.reminderDays)
        ? matometeSetting.reminderDays
        : 7,
      matometeReminderHour: Number.isInteger(matometeSetting?.reminderHour)
        ? matometeSetting.reminderHour
        : 8,
      budgetNoticeHour: Number.isInteger(noticeSetting?.noticeHour)
        ? noticeSetting.noticeHour
        : 8,
      dailySummaryEnabled: req.user?.financeDailySummaryEnabled === true,
      dailySummaryHour: Number.isInteger(req.user?.financeDailySummaryHour)
        ? req.user.financeDailySummaryHour
        : 7,
      walletManagementEnabled: groupDoc?.financeWalletManagementEnabled === true
    },
    categoryGroupTypes: expenseCategoryManaged
      ? CATEGORY_GROUP_TYPES.filter(type => type !== '支出項目')
      : CATEGORY_GROUP_TYPES,
    categoryGroupItemOptions,
    categoryGroups,
    expenseCategoryManaged,
    managedExpenseCategoryGroups,
    budgetMasterSummary: {
      saved: budgetMaster.saved,
      source: budgetMaster.source,
      useCategories: budgetMaster.use_categories,
      itemCount: budgetMaster.items.length,
      incomeCount: budgetMaster.income_items.length,
      deductionCount: budgetMaster.deduction_items.length,
      savingCount: budgetMaster.saving_items.length,
      locked: budgetYearLock.locked,
      nextYear: String(Number(selectedYear) + 1),
      categoryCount: budgetMaster.use_categories ? buildCategoryGroupsFromMaster(budgetMaster.items).length : 0,
      templateName: budgetMaster.template_name
    },
    quickMenuOptions: FINANCE_QUICK_MENU_ITEMS,
    quickMenuEnabled: req.user?.financeQuickMenuEnabled !== false,
    quickMenuSettings: buildQuickMenuItems(req.user?.financeQuickMenuItems).map((item) => ({
      key: item.key,
      customLabel: item.customLabel
    })),
    financeTagRegistrationEnabled: req.user?.financeTagRegistrationEnabled === true,
    financeTagInputEnabled: req.user?.financeTagInputEnabled === true,
    financeEntryMode: req.user?.financeEntryMode === 'list' ? 'list' : 'step'
  });
});

// タグ登録設定
router.post('/budget/tag-settings', isLoggedIn, async (req, res) => {
  const enabled = req.body.tag_registration === 'enabled';

  await FinanceUser.findByIdAndUpdate(req.user._id, {
    financeTagRegistrationEnabled: enabled
  });

  req.flash('success', `タグ登録を「${enabled ? 'する' : 'しない'}」に更新しました`);
  res.redirect('/finance/budget');
});

// よく使う項目フローティングメニュー設定
router.post('/budget/quick-menu-settings', isLoggedIn, async (req, res) => {
  try {
    const rows = req.body?.quickMenu;
    const list = Array.isArray(rows) ? rows : Object.values(rows || {});
    const cleaned = normalizeQuickMenuItems(list);
    const enabledValue = req.body?.quickMenuEnabled;
    const quickMenuEnabled = Array.isArray(enabledValue)
      ? enabledValue.includes('true')
      : enabledValue !== 'false';

    await FinanceUser.findByIdAndUpdate(req.user._id, {
      financeQuickMenuEnabled: quickMenuEnabled,
      financeQuickMenuItems: cleaned
    });

    req.flash('success', 'よく使う項目の設定を更新しました');
  } catch (err) {
    console.error('よく使う項目設定更新エラー:', err);
    req.flash('error', 'よく使う項目の設定更新に失敗しました');
  }
  res.redirect('/finance/budget');
});

// 上位カテゴリー設定
router.post('/budget/category-groups', isLoggedIn, async (req, res) => {
  try {
    const groupId = normalizeIdString(req.session.activeGroupId);
    if (!groupId) {
      req.flash('error', 'アクティブなグループが選択されていません');
      return res.redirect('/group_list');
    }

    const fiscalStartMonth = await getGroupFiscalStartMonth(groupId);
    const year = resolveBudgetYear(req.body.year, getCurrentFiscalYear(fiscalStartMonth));
    const master = await FinanceBudgetMaster.findOne({ group: groupId, year }).select('use_categories').lean();
    const expenseCategoryManaged = master?.use_categories === true;
    let rows = normalizeCategoryGroupRows(req.body.categoryGroups);
    const now = new Date();

    if (expenseCategoryManaged) {
      // 支出区分の上位カテゴリーは「支出項目の設定」で管理しているので、ここでは月次表示だけを更新する
      rows = rows.filter(row => row.target_type !== '支出項目');
      const rawMonthly = req.body.expenseCategoryMonthly;
      const monthlyNames = (Array.isArray(rawMonthly) ? rawMonthly : (rawMonthly ? [rawMonthly] : [])).map(String);
      await FinanceItemCategoryGroup.updateMany(
        { group: groupId, year, target_type: '支出項目' },
        { $set: { show_in_monthly_calendar: false, update_date: now } }
      );
      if (monthlyNames.length > 0) {
        await FinanceItemCategoryGroup.updateMany(
          { group: groupId, year, target_type: '支出項目', name: { $in: monthlyNames } },
          { $set: { show_in_monthly_calendar: true, update_date: now } }
        );
      }
      await FinanceItemCategoryGroup.deleteMany({ group: groupId, year, target_type: { $ne: '支出項目' } });
    } else {
      await FinanceItemCategoryGroup.deleteMany({ group: groupId, year });
    }
    if (rows.length > 0) {
      await FinanceItemCategoryGroup.insertMany(rows.map((row) => ({
        ...row,
        group: groupId,
        year,
        entry_date: now,
        update_date: now
      })));
    }

    req.flash('success', '上位カテゴリー設定を保存しました');
    return res.redirect(`/finance/budget?year=${encodeURIComponent(year)}`);
  } catch (err) {
    console.error('上位カテゴリー設定保存エラー:', err);
    req.flash('error', '上位カテゴリー設定の保存に失敗しました');
    return res.redirect('/finance/budget');
  }
});

// 支出項目の設定（グループ共通・年度ごと）
router.get('/budget/expense-items', isLoggedIn, async (req, res) => {
  try {
    const activeGroupId = normalizeIdString(req.session.activeGroupId);
    if (!activeGroupId) {
      req.flash('error', 'アクティブなグループが選択されていません');
      return res.redirect('/group_list');
    }
    const fiscalStartMonth = await getGroupFiscalStartMonth(activeGroupId);
    const year = resolveBudgetYear(req.query.year, getCurrentFiscalYear(fiscalStartMonth));
    const [{ groupDoc }, current, previousMaster, templateOptions, lock] = await Promise.all([
      getFinanceBudgetMembers(activeGroupId),
      loadBudgetMaster(activeGroupId, year),
      loadPreviousYearMaster(activeGroupId, year),
      fetchBudgetTemplateOptions(),
      getBudgetYearLock(activeGroupId, year)
    ]);
    if (!groupDoc) {
      req.flash('error', 'グループ情報が見つかりません');
      return res.redirect('/group_list');
    }

    // 新規・次年度の設定は「前年度から引き継ぐ」か「テンプレートを取り込む」を選んでから編集する
    let master = current;
    let mode = lock.locked ? 'locked' : 'edit';
    // 運用中の年度でも、確認のうえで項目の追加・名前の変更はできる
    if (lock.locked && req.query.operate === '1') mode = 'operate';
    if (!lock.locked) {
      const start = String(req.query.start || '');
      if (start === 'previous' && previousMaster) {
        master = { ...previousMaster, saved: false, source: 'previous', updatedAt: null };
      } else if (start === 'template') {
        const template = templateOptions.find(t => t.id === String(req.query.template || '')) || templateOptions[0];
        master = {
          saved: false,
          source: 'template',
          template_name: template.name,
          use_categories: template.use_categories,
          items: template.items,
          income_items: template.income_items || [],
          deduction_items: template.deduction_items || [],
          saving_items: template.saving_items || []
        };
      } else if (!hasMasterItems(current) || req.query.restart === '1') {
        mode = 'choose';
      }
    }

    res.render('finance/budgetExpenseItems', {
      year,
      groupName: groupDoc.group_name || 'グループ',
      master,
      mode,
      lock,
      currentSaved: current.saved,
      previousMaster,
      templateOptions,
      suggestedCategories: SUGGESTED_CATEGORIES
    });
  } catch (err) {
    console.error('❌ 予算項目設定の表示エラー:', err);
    req.flash('error', '予算項目の設定画面を表示できませんでした');
    res.redirect('/finance/budget');
  }
});

router.post('/budget/expense-items', isLoggedIn, async (req, res) => {
  const activeGroupId = normalizeIdString(req.session.activeGroupId);
  if (!activeGroupId) {
    req.flash('error', 'アクティブなグループが選択されていません');
    return res.redirect('/group_list');
  }
  const fiscalStartMonth = await getGroupFiscalStartMonth(activeGroupId);
  const year = resolveBudgetYear(req.body.year, getCurrentFiscalYear(fiscalStartMonth));
  const backUrl = `/finance/budget/expense-items?year=${encodeURIComponent(year)}`;
  try {
    const lock = await getBudgetYearLock(activeGroupId, year);
    if (lock.locked && req.body.confirm_operating !== 'on') {
      req.flash('error', `${year}年度は運用中です。年度途中の修正は、内容を確認するチェックを入れてから保存してください。`);
      return res.redirect(`${backUrl}&operate=1`);
    }

    const useCategories = parseUseCategories(req.body.use_categories);
    const items = normalizeMasterItems(req.body.items, { useCategories });
    const incomeItems = normalizeMasterItems(req.body.incomeItems);
    const deductionItems = normalizeMasterItems(req.body.deduItems);
    const savingItems = normalizeMasterItems(req.body.savingItems);
    if (items.length === 0) {
      req.flash('error', '支出項目を1つ以上登録してください');
      return res.redirect(lock.locked ? `${backUrl}&operate=1` : backUrl);
    }

    const { members } = await getFinanceBudgetMembers(activeGroupId);
    // 個人予算がまだない年度は、従来のグループ予算から作ってから変更を反映する
    await seedPersonalBudgetsIfMissing({ groupId: activeGroupId, year, members });

    const previous = await loadBudgetMaster(activeGroupId, year);
    const lists = {
      expense: { laCf: '支出項目', items, changes: diffMasterItems({ previousNames: previous.items.map(r => r.item), rowsInput: req.body.items, items }) },
      income: { laCf: '収入項目', items: incomeItems, changes: diffMasterItems({ previousNames: previous.income_items.map(r => r.item), rowsInput: req.body.incomeItems, items: incomeItems }) },
      deduction: { laCf: '控除項目', items: deductionItems, changes: diffMasterItems({ previousNames: previous.deduction_items.map(r => r.item), rowsInput: req.body.deduItems, items: deductionItems }) },
      saving: { laCf: '貯蓄項目', items: savingItems, changes: diffMasterItems({ previousNames: previous.saving_items.map(r => r.item), rowsInput: req.body.savingItems, items: savingItems }) }
    };

    // 運用中の年度：明細で使っている項目は削除できない（名前の変更はできる）
    if (lock.locked) {
      const blocked = [];
      for (const list of Object.values(lists)) {
        const usage = await countItemUsageInYear({ groupId: activeGroupId, laCf: list.laCf, names: list.changes.removed, start: lock.start, end: lock.end });
        usage.forEach((count, name) => blocked.push(`${list.laCf.replace('項目', '')}「${name}」（明細${count}件）`));
      }
      if (blocked.length > 0) {
        req.flash('error', `この年度の明細で使っている項目は削除できません：${blocked.join('、')}。使わなくなった項目は、メンバーの予算額を0円にしてください。`);
        return res.redirect(`${backUrl}&operate=1`);
      }
    }

    await FinanceBudgetMaster.findOneAndUpdate(
      { group: activeGroupId, year },
      {
        $set: {
          use_categories: useCategories,
          items,
          income_items: incomeItems,
          deduction_items: deductionItems,
          saving_items: savingItems,
          template_name: String(req.body.template_name || previous.template_name || '').trim().slice(0, 60),
          updatedBy: req.user._id
        }
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    if (useCategories) {
      await syncExpenseCategoryGroupsFromMaster({ groupId: activeGroupId, year, items });
    }
    await applyBudgetMasterChangesToPersonal({
      groupId: activeGroupId,
      year,
      lists,
      memberIds: members.map(member => member.id)
    });
    let renamedData = { entries: 0, regularEntries: 0 };
    if (lock.locked) {
      for (const list of Object.values(lists)) {
        const result = await renameItemsInYearData({ groupId: activeGroupId, year, laCf: list.laCf, renamed: list.changes.renamed, start: lock.start, end: lock.end });
        renamedData.entries += result.entries;
        renamedData.regularEntries += result.regularEntries;
      }
    }
    await aggregatePersonalBudgetsToGroup({ groupId: activeGroupId, year });
    await logAction({ req, action: lock.locked ? '年度途中の修正' : '保存', target: '予算項目の設定' });

    const count = (key) => Object.values(lists).reduce((sum, list) => sum + list.changes[key].length, 0);
    const notes = [];
    if (count('renamed')) notes.push(`名前の変更 ${count('renamed')}件`);
    if (count('added')) notes.push(`追加 ${count('added')}件`);
    if (count('removed')) notes.push(`削除 ${count('removed')}件`);
    if (renamedData.entries) notes.push(`登録済みの明細 ${renamedData.entries}件の項目名を変更`);
    if (renamedData.regularEntries) notes.push(`定期入力 ${renamedData.regularEntries}件の項目名を変更`);
    req.flash('success', `${year}年度の予算項目を保存しました${notes.length ? `（${notes.join('・')}）` : ''}。続けて各メンバーの予算額を設定してください。`);
    return res.redirect(`/finance/budget?year=${encodeURIComponent(year)}`);
  } catch (err) {
    console.error('❌ 予算項目設定の保存エラー:', err);
    req.flash('error', '予算項目の保存に失敗しました');
    return res.redirect(backUrl);
  }
});

// グループ予算確認画面
router.get('/budget/group-summary', isLoggedIn, async (req, res) => {
  try {
    const activeGroupId = req.session.activeGroupId;
    if (!activeGroupId) {
      req.flash('error', 'アクティブなグループが選択されていません');
      return res.redirect('/group_list');
    }

    const fiscalStartMonth = await getGroupFiscalStartMonth(activeGroupId);
    const selectedYear = resolveBudgetYear(req.query.year, getCurrentFiscalYear(fiscalStartMonth));
    const { groupDoc, members } = await getFinanceBudgetMembers(activeGroupId);
    if (!groupDoc) {
      req.flash('error', 'グループ情報が見つかりません');
      return res.redirect('/finance/budget');
    }

    await seedPersonalBudgetsIfMissing({
      groupId: activeGroupId,
      year: selectedYear,
      members
    });

    const memberObjectIds = members
      .map((member) => member.id)
      .filter((id) => mongoose.Types.ObjectId.isValid(id))
      .map((id) => new mongoose.Types.ObjectId(id));

    const personalExpenseQuery = { group: activeGroupId, year: selectedYear };
    const personalItemQuery = { group: activeGroupId, year: selectedYear };
    if (memberObjectIds.length > 0) {
      personalExpenseQuery.user = { $in: memberObjectIds };
      personalItemQuery.user = { $in: memberObjectIds };
    } else {
      personalExpenseQuery.user = { $in: [] };
      personalItemQuery.user = { $in: [] };
    }

    const [personalExpenseRows, personalItemRows, groupExpenseRows, groupItemRows] = await Promise.all([
      PersonalBudget.find(personalExpenseQuery).lean(),
      PersonalItem.find(personalItemQuery).lean(),
      Budget.find({ group: activeGroupId, year: selectedYear }).lean(),
      Items.find({ group: activeGroupId, year: selectedYear }).lean()
    ]);

    const hasPersonalData = personalExpenseRows.length > 0 || personalItemRows.length > 0;
    const expenseRows = hasPersonalData
      ? buildMemberBreakdownRows({ docs: personalExpenseRows, members, keyField: 'expense_item' })
      : buildGroupOnlyRows({ docs: groupExpenseRows, keyField: 'expense_item' });
    const incomeRows = hasPersonalData
      ? buildMemberBreakdownRows({ docs: personalItemRows, members, keyField: 'item', laCf: '収入項目' })
      : buildGroupOnlyRows({ docs: groupItemRows, keyField: 'item', laCf: '収入項目' });
    const deductionRows = hasPersonalData
      ? buildMemberBreakdownRows({ docs: personalItemRows, members, keyField: 'item', laCf: '控除項目' })
      : buildGroupOnlyRows({ docs: groupItemRows, keyField: 'item', laCf: '控除項目' });
    const savingRows = hasPersonalData
      ? buildMemberBreakdownRows({ docs: personalItemRows, members, keyField: 'item', laCf: '貯蓄項目' })
      : buildGroupOnlyRows({ docs: groupItemRows, keyField: 'item', laCf: '貯蓄項目' });

    res.render('finance/budgetGroupSummary', {
      selectedYear,
      groupName: groupDoc.group_name || 'グループ',
      members,
      hasPersonalData,
      sections: [
        { title: '収入項目', rows: incomeRows },
        { title: '控除項目', rows: deductionRows },
        { title: '貯蓄項目', rows: savingRows },
        { title: '支出項目', rows: expenseRows }
      ]
    });
  } catch (err) {
    console.error('❌ グループ予算確認の取得エラー:', err);
    req.flash('error', 'グループ予算確認の取得に失敗しました');
    res.redirect('/finance/budget');
  }
});

// 予算通知設定の保存
router.post('/budget/notice-settings', isLoggedIn, async (req, res) => {
  const enabled = req.body.notice_enabled === 'on';
  const raw = [req.body.notice_threshold1, req.body.notice_threshold2, req.body.notice_threshold3];
  const thresholds = raw
    .map(v => Number(v))
    .filter(v => Number.isInteger(v) && v >= 0 && v <= 100);
  const unique = Array.from(new Set(thresholds)).slice(0, 3);

  await FinanceUser.findByIdAndUpdate(req.user._id, {
    financeBudgetNoticeEnabled: enabled,
    financeBudgetNoticeThresholds: unique.length > 0 ? unique : [50, 80, 90]
  });

  req.flash('success', '予算通知の設定を更新しました');
  res.redirect('/finance/budget');
});

// 前日の入力サマリーメール設定
router.post('/budget/daily-summary-settings', isLoggedIn, async (req, res) => {
  const enabled = req.body.daily_summary_enabled === 'on';
  const hour = Number(req.body.daily_summary_hour);
  const validHour = Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : 7;

  await FinanceUser.findByIdAndUpdate(req.user._id, {
    financeDailySummaryEnabled: enabled,
    financeDailySummaryHour: validHour
  });

  req.flash('success', '前日の入力サマリーメール設定を更新しました');
  res.redirect('/finance/budget');
});

// 年度の開始月設定
router.post('/budget/fiscal-start-month', isLoggedIn, async (req, res) => {
  try {
    const groupId = req.session.activeGroupId;
    if (!groupId) {
      req.flash('error', 'アクティブなグループが選択されていません');
      return res.redirect('/finance/budget');
    }
    const month = normalizeFiscalStartMonth(req.body.fiscal_start_month);
    await Group.findByIdAndUpdate(groupId, { financeFiscalStartMonth: month });
    req.flash('success', '年度の開始月を更新しました');
    return res.redirect('/finance/budget');
  } catch (err) {
    console.error('年度の開始月更新エラー:', err);
    req.flash('error', '年度の開始月の更新に失敗しました');
    return res.redirect('/finance/budget');
  }
});

// お財布管理設定
router.post('/budget/wallet-settings', isLoggedIn, async (req, res) => {
  try {
    const groupId = req.session.activeGroupId;
    if (!groupId) {
      req.flash('error', 'アクティブなグループが選択されていません');
      return res.redirect('/finance/budget');
    }

    const enabled = req.body.wallet_management === 'enabled';
    await Group.findByIdAndUpdate(groupId, {
      financeWalletManagementEnabled: enabled
    });

    req.flash('success', `お財布管理を「${enabled ? 'する' : 'しない'}」に更新しました`);
    return res.redirect('/finance/budget');
  } catch (err) {
    console.error('お財布管理設定更新エラー:', err);
    req.flash('error', 'お財布管理設定の更新に失敗しました');
    return res.redirect('/finance/budget');
  }
});

// まとめて入力 催促メール設定の保存
router.post('/budget/matomete-settings', isLoggedIn, async (req, res) => {
  const days = Number(req.body.matomete_reminder_days);
  const validDays = Number.isInteger(days) && days >= 1 && days <= 31 ? days : 7;
  const hour = Number(req.body.matomete_reminder_hour);
  const validHour = Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : 8;

  const groupId = req.session.activeGroupId;
  await MatometeSetting.findOneAndUpdate(
    { group: groupId },
    { reminderDays: validDays, reminderHour: validHour },
    { upsert: true, new: true }
  );

  req.flash('success', 'まとめて入力の催促設定を更新しました');
  res.redirect('/finance/budget');
});

// 予算到達メールの送信時間設定
router.post('/budget/notice-time', isLoggedIn, async (req, res) => {
  const hour = Number(req.body.budget_notice_hour);
  const validHour = Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : 8;
  const groupId = req.session.activeGroupId;
  await FinanceBudgetNoticeSetting.findOneAndUpdate(
    { group: groupId },
    { noticeHour: validHour },
    { upsert: true, new: true }
  );
  req.flash('success', '予算到達メールの送信時間を更新しました');
  res.redirect('/finance/budget');
});

// 予算到達メールのテスト送信
router.post('/budget/notice-test', isLoggedIn, async (req, res) => {
  try {
    if (process.env.NODE_ENV === 'production') {
      return res.redirect('/finance/budget');
    }
    const groupId = req.session.activeGroupId;
    const objectId = typeof groupId === 'string'
      ? new mongoose.Types.ObjectId(groupId)
      : groupId;
    const group = await Group.findById(objectId).populate('members');
    const memberEmails = (group?.members || [])
      .map(m => m.email)
      .filter(Boolean);
    if (memberEmails.length === 0) {
      req.flash('error', '送信先が見つかりませんでした');
      return res.redirect('/finance/budget');
    }
    const today = new Date();
    const monthStart = new Date(today.getFullYear(), today.getMonth(), 1, 0, 0, 0, 0);
    const monthEnd = new Date(today.getFullYear(), today.getMonth() + 1, 0, 23, 59, 59, 999);
    const daysInMonth = monthEnd.getDate();
    const dayRate = Math.round((today.getDate() / daysInMonth) * 1000) / 10;
    const yearStr = String(today.getFullYear());

    const budgets = await Budget.find({ group: objectId, year: yearStr }).sort({ display_order: 1 }).lean();
    const budgetMap = new Map(budgets.map(b => [b.expense_item || '未分類', Number(b.budget) || 0]));
    const totalBudget = Array.from(budgetMap.values()).reduce((sum, v) => sum + v, 0);
    const expenseAgg = await Finance.aggregate([
      { $match: { group: objectId, user: req.user._id, cf: '支出', date: { $gte: monthStart, $lte: monthEnd } } },
      { $group: { _id: '$expense_item', total: { $sum: '$amount' } } }
    ]);
    const actualMap = new Map(expenseAgg.map(r => [r._id || '未分類', Number(r.total) || 0]));
    const totalActual = Array.from(actualMap.values()).reduce((sum, v) => sum + v, 0);
    const totalRate = totalBudget > 0 ? Math.round((totalActual / totalBudget) * 1000) / 10 : 0;

    const thresholdsBase = Array.isArray(req.user?.financeBudgetNoticeThresholds)
      ? req.user.financeBudgetNoticeThresholds
      : [50, 80, 90];
    const thresholds = Array.from(new Set(
      thresholdsBase
        .map(v => Number(v))
        .filter(v => Number.isInteger(v) && v >= 0 && v <= 100)
        .concat([100])
    ));

    const alerts = budgets
      .map(b => {
        const name = b.expense_item || '未分類';
        const budget = Number(b.budget) || 0;
        const actual = actualMap.get(name) || 0;
        const rate = budget > 0 ? Math.round((actual / budget) * 1000) / 10 : 0;
        const satisfied = thresholds.filter(t => rate >= t);
        if (satisfied.length === 0) return null;
        return {
          targetLabel: name,
          actualRate: rate,
          budget,
          actual,
          over: true,
          threshold: Math.max(...satisfied)
        };
      })
      .filter(Boolean);

    await sendMail({
      to: memberEmails,
      subject: '【家計簿】予算の到達状況（テスト送信）',
      templateName: 'budgetNotice',
      templateData: {
        name: req.user.displayname || req.user.username,
        month: `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`,
        dayRate,
        groups: [
          {
            groupName: group?.group_name || 'テストグループ',
            totalRate,
            alerts
          }
        ],
        budgetUrl: `${process.env.BASE_URL || 'http://localhost:3000'}/finance/budget`
      }
    });
    req.flash('success', 'テストメールを送信しました');
    res.redirect('/finance/budget');
  } catch (err) {
    console.error('Budget notice test mail error:', err);
    req.flash('error', 'テストメールの送信に失敗しました');
    res.redirect('/finance/budget');
  }
});

// 年度別の区分候補を取得（新規登録/編集のプルダウン更新用）
router.get('/budget/items', isLoggedIn, async (req, res) => {
  try {
    const requestedGroupId = normalizeIdString(req.query.groupId) || normalizeIdString(req.session.activeGroupId);
    const { availableGroupIds } = await getFinanceEditableGroupsForUser(req.user._id);
    if (!requestedGroupId) {
      return res.status(400).json({ error: 'groupId が不足しています' });
    }
    if (!availableGroupIds.has(requestedGroupId)) {
      return res.status(403).json({ error: 'このグループの候補は取得できません' });
    }
    const fiscalStartMonth = await getGroupFiscalStartMonth(requestedGroupId);
    const targetYear = req.query.year
      ? String(req.query.year)
      : resolveFiscalYearForValue(req.query.date, fiscalStartMonth);
    const {
      ex_cfs,
      in_items,
      dedu_cfs,
      saving_cfs,
      pay_cfs,
      allUsers,
      common_tags
    } = await buildFinanceFormOptions({
      groupId: requestedGroupId,
      year: targetYear,
      userId: req.user?._id
    });

    res.json({
      ex_cfs,
      in_items,
      dedu_cfs,
      saving_cfs,
      pay_cfs,
      users: serializeFinanceUsers(allUsers),
      common_tags
    });
  } catch (err) {
    console.error('❌ 年度別区分取得エラー:', err);
    res.status(500).json({ error: '内部エラーが発生しました' });
  }
});

// 年度予算登録画面の表示
router.post('/budget/setup', isLoggedIn, async (req, res) => {
  try {
    const activeGroupId = normalizeIdString(req.session.activeGroupId);
    const requestedGroupId = normalizeIdString(req.body.groupId) || activeGroupId;
    if (!activeGroupId || !requestedGroupId || activeGroupId !== requestedGroupId) {
      req.flash('error', '対象グループの予算設定はできません');
      return res.redirect('/finance/budget');
    }
    const year = resolveBudgetYear(req.body.year, new Date().getFullYear());
    const requestedUserId = normalizeIdString(req.body.userId) || normalizeIdString(req.user._id);

    const { members } = await getFinanceBudgetMembers(activeGroupId);
    const targetMember = members.find((member) => member.id === requestedUserId);
    if (!targetMember) {
      req.flash('error', '対象ユーザーがグループに見つかりません');
      return res.redirect(`/finance/budget?year=${encodeURIComponent(year)}`);
    }

    await seedPersonalBudgetsIfMissing({
      groupId: activeGroupId,
      year,
      members
    });

    const [master, lock, personalExpenseRows, personalItemRows] = await Promise.all([
      loadBudgetMaster(activeGroupId, year),
      getBudgetYearLock(activeGroupId, year),
      PersonalBudget.find({ group: activeGroupId, user: requestedUserId, year }).sort({ display_order: 1 }).lean(),
      PersonalItem.find({ group: activeGroupId, user: requestedUserId, year }).sort({ display_order: 1 }).lean()
    ]);
    // グループ共通の項目に、本人の「使う／使わない」と予算額を重ねる。運用中の年度は使っている項目だけを出す
    const selection = (masterItems, personalRows, keyField) => {
      const rows = buildPersonalSelectionRows({ masterItems, personalRows, keyField });
      return lock.locked ? rows.filter(row => personalRows.length === 0 ? false : row.checked) : rows;
    };
    const byLaCf = (laCf) => personalItemRows.filter(row => row.la_cf === laCf);
    const budgetItems = selection(master.items, personalExpenseRows, 'expense_item');
    const incomeItems = selection(master.income_items, byLaCf('収入項目'), 'item');
    const deduItems = selection(master.deduction_items, byLaCf('控除項目'), 'item');
    const savingItems = selection(master.saving_items, byLaCf('貯蓄項目'), 'item');

    res.render('finance/budget', {
      groupId: activeGroupId,
      year,
      userId: requestedUserId,
      targetUserName: targetMember.name,
      budgetItems,
      useCategories: master.use_categories,
      masterSaved: master.saved,
      locked: lock.locked,
      incomeItems,
      deduItems,
      savingItems
    });
  } catch (err) {
    console.error('❌ /budget/setup でエラー:', err);
    req.flash('error', '個人予算画面の表示に失敗しました');
    res.redirect('/finance/budget');
  }
});

//支出項目、収入・控除・貯蓄項目　予算の保存
router.post('/budget/save', isLoggedIn, async (req, res) => {
  try {
    const activeGroupId = normalizeIdString(req.session.activeGroupId);
    const requestedGroupId = normalizeIdString(req.body.groupId) || activeGroupId;
    if (!activeGroupId || !requestedGroupId || activeGroupId !== requestedGroupId) {
      req.flash('error', '対象グループの予算保存はできません');
      return res.redirect('/finance/budget');
    }
    const year = resolveBudgetYear(req.body.year, new Date().getFullYear());
    const targetUserId = normalizeIdString(req.body.userId) || normalizeIdString(req.user._id);
    const { members } = await getFinanceBudgetMembers(activeGroupId);
    if (!members.some((member) => member.id === targetUserId)) {
      req.flash('error', '対象ユーザーがグループに見つかりません');
      return res.redirect(`/finance/budget?year=${encodeURIComponent(year)}`);
    }

    const [master, lock, currentExpenseRows, currentItemRows] = await Promise.all([
      loadBudgetMaster(activeGroupId, year),
      getBudgetYearLock(activeGroupId, year),
      PersonalBudget.find({ group: activeGroupId, year, user: targetUserId }).lean(),
      PersonalItem.find({ group: activeGroupId, year, user: targetUserId }).lean()
    ]);
    const now = new Date();

    // 支出・収入・控除・貯蓄：グループ共通の項目から選ぶ
    const lists = [
      { Model: PersonalBudget, keyField: 'expense_item', input: req.body.items, masterItems: master.items, current: currentExpenseRows, filter: {} },
      { Model: PersonalItem, keyField: 'item', input: req.body.incomeItems, masterItems: master.income_items, current: currentItemRows.filter(r => r.la_cf === '収入項目'), filter: { la_cf: '収入項目' } },
      { Model: PersonalItem, keyField: 'item', input: req.body.deduItems, masterItems: master.deduction_items, current: currentItemRows.filter(r => r.la_cf === '控除項目'), filter: { la_cf: '控除項目' } },
      { Model: PersonalItem, keyField: 'item', input: req.body.savingItems, masterItems: master.saving_items, current: currentItemRows.filter(r => r.la_cf === '貯蓄項目'), filter: { la_cf: '貯蓄項目' } }
    ];
    for (const list of lists) {
      const baseFilter = { group: activeGroupId, year, user: targetUserId, ...list.filter };
      const currentNames = new Set(list.current.map(row => row[list.keyField]));
      if (lock.locked) {
        // 運用中の年度は、いま使っている項目の予算額だけを更新する（項目の追加・削除はしない）
        const rows = parsePersonalSelection(list.input, { allowedNames: currentNames, keyField: list.keyField, requireCheck: false });
        if (rows.length > 0) {
          await list.Model.bulkWrite(rows.map(row => ({
            updateMany: {
              filter: { ...baseFilter, [list.keyField]: row[list.keyField] },
              update: { $set: { budget: row.budget, update_date: now } }
            }
          })));
        }
        continue;
      }
      const masterOrder = new Map(list.masterItems.map((row, index) => [row.item, index + 1]));
      const allowed = new Set([...masterOrder.keys(), ...currentNames]);
      const selected = parsePersonalSelection(list.input, { allowedNames: allowed, keyField: list.keyField });
      await list.Model.deleteMany(baseFilter);
      if (selected.length > 0) {
        await list.Model.insertMany(selected.map(row => ({
          ...baseFilter,
          display_order: masterOrder.get(row[list.keyField]) || (list.masterItems.length + row.display_order),
          [list.keyField]: row[list.keyField],
          budget: row.budget,
          entry_date: now,
          update_date: now
        })));
      }
    }

    await aggregatePersonalBudgetsToGroup({ groupId: activeGroupId, year });

    req.flash('success', '個人予算を保存し、グループ予算を再計算しました');
    await logAction({ req, action: '保存', target: '個人年度予算' });
    return res.redirect(`/finance/budget?year=${encodeURIComponent(year)}`);
  } catch (err) {
    console.error('❌ /budget/save でエラー:', err);
    req.flash('error', '個人予算の保存に失敗しました');
    return res.redirect('/finance/budget');
  }
});

// 支払い方法登録画面の表示
router.get('/payment-items', isLoggedIn, async (req, res) => {
    const activeGroupId = req.session.activeGroupId;
    const paymentItems = await PaymentItem.find({ group: activeGroupId, user: req.user._id }).populate('user').populate('group').sort({ display_order: 1 });
    res.render('finance/paymentItem', { paymentItems });
});

//支払い方法　登録・更新処理
router.post('/payment-items', isLoggedIn, async (req, res) => {
  try {
    const { ids = [], names = [], orders = [], lives = [] } = req.body;

    for (let i = 0; i < names.length; i++) {
      const name = names[i]?.trim();
      const order = parseInt(orders[i], 10);

      // 🛡️ 入力が空ならスキップ（新規追加行など）
      if (!name) continue;

      const update = {
        paymentItem: name,
        display_order: !isNaN(order) ? order : 0,
        isLive: lives.includes(String(i)),
        update_date: new Date()
      };

      if (ids[i]) {
        await PaymentItem.findByIdAndUpdate(ids[i], update);
      } else {
        await PaymentItem.create({
          ...update,
          user: req.user._id,
          group: req.session.activeGroupId,
          entry_date: new Date()
        });
      }
    }

    req.flash('success', '支払い方法を更新しました');
    res.redirect('/finance/payment-items');
  } catch (err) {
    console.error('保存エラー:', err);
    req.flash('error', '保存中にエラーが発生しました');
    res.redirect('/finance/payment-items');
  }
});

// 支払い方法の削除
router.delete('/payment-items/:id', isLoggedIn, async (req, res) => {
  await PaymentItem.findByIdAndDelete(req.params.id);
  req.flash('success', '支払い方法を削除しました');
  res.redirect('/finance/payment-items');
});

//新規レシートから家計簿登録の流れ
//レシート読み取り、結果表示の画面（OCR+GPT補正対応）
router.get('/receipt/new', isLoggedIn, async (req, res) => {
    const activeGroupId = req.session.activeGroupId;
    if (!activeGroupId) {
        req.flash('error', 'アクティブなグループが選択されていません');
        return res.redirect('/group_list');
    }
    const fiscalStartMonth = await getGroupFiscalStartMonth(activeGroupId);
    const yearForItems = getCurrentFiscalYear(fiscalStartMonth);
    await loadCfItems(req, yearForItems, fiscalStartMonth);
    const [currentUser, receiptCategories] = await Promise.all([
      FinanceUser.findById(req.user._id),
      loadReceiptCategories(activeGroupId, yearForItems)
    ]);

    res.render('receipt/new', {
        page: 'receipt',
        currentUser,
        activeGroupId,
        pay_cfs: global.pay_cfs,
        receiptCategories,
        memo: ''
    });
});

// レシートの明細に割り当てる予算項目（その年度のグループ共通の支出項目。説明・上位カテゴリーつき）
const RECEIPT_TAX_CATEGORY = '外税';
async function loadReceiptCategories(groupId, year) {
  const master = await loadBudgetMaster(groupId, year);
  let categories = master.items.map(row => ({
    name: row.item,
    group: master.use_categories ? (row.category || '') : '',
    description: row.description || ''
  }));
  if (categories.length === 0) {
    categories = ex_cfs.map(name => ({ name, group: '', description: '' }));
  }
  return categories.filter(c => c.name !== RECEIPT_TAX_CATEGORY);
}

// このグループで過去に明細へ付けた予算項目（商品名 → 予算項目）
async function loadReceiptHistory(groupId, categoryNames) {
  if (!mongoose.Types.ObjectId.isValid(String(groupId))) return new Map();
  const rows = await Finance.aggregate([
    { $match: { group: new mongoose.Types.ObjectId(String(groupId)), 'tags.0': { $exists: true } } },
    { $sort: { date: -1, _id: -1 } },
    { $limit: 3000 },
    { $unwind: '$tags' },
    { $project: { _id: 0, name: '$tags.name', category: '$tags.category' } }
  ]);
  return buildHistoryMap(rows, new Set(categoryNames));
}

// レシート画像の読み取り（Google Cloud Vision → 行の復元 → AI で明細化 → 検算 → 予算項目の割り当て）
router.post('/ocrNew', isLoggedIn, upload.single('receiptImage'), async (req, res) => {
  const uploadedPath = req.file?.path;
  const cleanup = () => { if (uploadedPath) fs.unlink(uploadedPath, () => {}); };
  if (!uploadedPath) {
    return res.status(400).json({ success: false, message: 'レシート画像が見つかりません' });
  }
  const groupId = req.session.activeGroupId;
  if (!groupId) {
    cleanup();
    return res.status(400).json({ success: false, message: 'アクティブなグループが選択されていません' });
  }

  let imageBuffer;
  try {
    imageBuffer = await prepareReceiptImage(uploadedPath);
  } catch (err) {
    console.error('❌ レシート画像の変換に失敗:', err);
    cleanup();
    return res.status(400).json({ success: false, message: '画像を読み込めませんでした。JPEG・PNG・HEIC の画像を指定してください。' });
  }
  cleanup();

  try {
    const fiscalStartMonth = await getGroupFiscalStartMonth(groupId);
    const year = getCurrentFiscalYear(fiscalStartMonth);
    const categories = await loadReceiptCategories(groupId, year);
    const categoryNames = categories.map(c => c.name);
    const [visionResult, history, dictionary] = await Promise.all([
      getVisionClient().documentTextDetection({ image: { content: imageBuffer } }),
      loadReceiptHistory(groupId, categoryNames),
      DictEntry.find({}).select('word category').lean()
    ]);
    const textAnnotations = visionResult?.[0]?.textAnnotations || [];
    const ocrText = textAnnotations[0]?.description || '';
    if (!ocrText.trim()) {
      return res.json({ success: false, message: '文字を読み取れませんでした。明るい場所で、レシート全体が入るように撮影してください。' });
    }

    const result = await analyzeReceipt({ textAnnotations, imageBuffer, categories, history, dictionary });

    try {
      await OCRLog.create({
        content: ocrText,
        group: mongoose.Types.ObjectId.isValid(String(groupId)) ? groupId : undefined,
        extracted: {
          storeName: result.storeName || '',
          amount: result.total ? String(result.total) : '',
          date: result.date || ''
        },
        corrected: {
          storeName: result.storeName,
          amount: result.total ? String(result.total) : '',
          date: result.date,
          tags: result.items.map(item => ({ name: item.name, category: item.category, gptCategory: item.categorySource, price: item.price }))
        },
        analysis: {
          lines: result.lines,
          items: result.items,
          taxMode: result.taxMode,
          externalTax: result.externalTax,
          taxSource: result.taxSource,
          itemTotal: result.itemTotal,
          total: result.total,
          difference: result.difference,
          isConsistent: result.isConsistent,
          warnings: result.warnings,
          attempts: result.attempts,
          elapsedMs: result.elapsedMs
        }
      });
    } catch (logErr) {
      console.error('OCRログの保存に失敗:', logErr.message);
    }

    res.json({
      success: true,
      storeName: result.storeName,
      date: result.date,
      amount: result.total,
      taxMode: result.taxMode,
      externalTax: result.externalTax,
      taxBreakdown: result.taxBreakdown,
      taxSourceLabel: result.taxSourceLabel,
      items: result.items.map(item => ({
        name: item.name,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        amount: item.amount,
        discount: item.discount,
        price: item.price,
        taxRate: item.taxRate,
        category: item.category,
        categorySource: item.categorySource,
        confidence: item.confidence,
        note: item.note,
        source: item.source,
        isDiscount: Boolean(item.isDiscount)
      })),
      itemTotal: result.itemTotal,
      computedTotal: result.computedTotal,
      difference: result.difference,
      isConsistent: result.isConsistent,
      warnings: result.warnings,
      lines: result.lines
    });
  } catch (err) {
    console.error('❌ OCR処理に失敗:', err);
    res.status(500).json({ success: false, message: 'レシートの読み取りに失敗しました。時間をおいてもう一度お試しください。' });
  }
});

// レシートの明細の保存データを検証する（画面から送られた JSON）
const parseReceiptSubmission = (raw, allowedCategories) => {
  let data = raw;
  if (typeof raw === 'string') {
    try { data = JSON.parse(raw); } catch (e) { data = null; }
  }
  if (!data || !Array.isArray(data.items)) return { error: '明細がありません' };
  const toInt = (v) => Math.round(Number(String(v ?? '').replace(/,/g, '')));
  const items = [];
  for (const row of data.items.slice(0, 300)) {
    const name = String(row?.name || '').trim().slice(0, 100);
    const category = String(row?.category || '').trim();
    const price = toInt(row?.price);
    if (!name && !price) continue;
    if (!name) return { error: '商品名が空の明細があります' };
    if (!Number.isFinite(price)) return { error: `「${name}」の金額が数値ではありません` };
    if (!allowedCategories.has(category)) return { error: `「${name}」の予算項目を選んでください` };
    const quantity = Number(row?.quantity);
    const unitPrice = toInt(row?.unitPrice);
    const discount = Math.abs(toInt(row?.discount)) || 0;
    items.push({
      name,
      category,
      price,
      quantity: Number.isFinite(quantity) && quantity > 0 ? quantity : 1,
      unit_price: Number.isFinite(unitPrice) ? unitPrice : price,
      discount
    });
  }
  if (items.length === 0) return { error: '明細がありません' };
  const externalTax = Math.max(0, toInt(data.externalTax) || 0);
  return { items, externalTax };
};

//OCR結果を受けて新規登録処理（POST /receipt/create）
router.post('/receipt/create', isLoggedIn, async (req, res) => {
  try {
    const groupId = req.session.activeGroupId;
    if (!groupId) {
      req.flash('error', 'アクティブなグループが選択されていません');
      return res.redirect('/group_list');
    }
    const { date, storeName, payment_type, amount: receiptAmount, memo } = req.body;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) {
      req.flash('error', '支払日を入力してください');
      return res.redirect('/finance/receipt/new');
    }
    if (!payment_type || payment_type === 'Please Choice') {
      req.flash('error', '支払種別を選択してください');
      return res.redirect('/finance/receipt/new');
    }

    const fiscalStartMonth = await getGroupFiscalStartMonth(groupId);
    const categories = await loadReceiptCategories(groupId, resolveFiscalYearForValue(date, fiscalStartMonth));
    const currentYearCategories = await loadReceiptCategories(groupId, getCurrentFiscalYear(fiscalStartMonth));
    const allowed = new Set([...categories, ...currentYearCategories].map(c => c.name));
    const submission = parseReceiptSubmission(req.body.receiptData, allowed);
    if (submission.error) {
      req.flash('error', `保存できません。${submission.error}`);
      return res.redirect('/finance/receipt/new');
    }

    // 合計の検算：明細（値引き後）＋外税 ＝ レシート合計
    const expectedAmount = Math.round(Number(receiptAmount));
    const itemTotal = submission.items.reduce((sum, item) => sum + item.price, 0);
    const computedTotal = itemTotal + submission.externalTax;
    if (!Number.isFinite(expectedAmount) || expectedAmount <= 0 || expectedAmount !== computedTotal) {
      req.flash('error', `保存できません。合計金額(${expectedAmount || 0}円)と明細合計＋外税(${computedTotal}円)が一致していません。`);
      return res.redirect('/finance/receipt/new');
    }

    const jsDate = new Date(date);
    const month = jsDate.getMonth() + 1;
    const day = jsDate.getDate();

    // 予算項目ごとに 1 件の家計簿明細にまとめ、商品はタグとして持たせる
    const grouped = new Map();
    submission.items.forEach((item) => {
      if (!grouped.has(item.category)) grouped.set(item.category, []);
      grouped.get(item.category).push(item);
    });
    if (submission.externalTax > 0) {
      grouped.set(RECEIPT_TAX_CATEGORY, [
        ...(grouped.get(RECEIPT_TAX_CATEGORY) || []),
        { name: RECEIPT_TAX_CATEGORY, category: RECEIPT_TAX_CATEGORY, price: submission.externalTax, quantity: 1, unit_price: submission.externalTax, discount: 0 }
      ]);
    }

    const now = new Date();
    const docs = [...grouped.entries()].map(([category, tags]) => ({
      date,
      cf: '支出',
      content: String(storeName || '').trim(),
      expense_item: category,
      amount: tags.reduce((sum, tag) => sum + tag.price, 0),
      payment_type,
      month,
      day,
      user: new mongoose.Types.ObjectId(req.user._id),
      group: groupId,
      tags,
      entry_date: now,
      memo: memo || ''
    }));

    await Finance.insertMany(docs);
    await logAction({ req, action: '登録', target: `レシート（${docs.length}件）` });
    req.flash('success', `レシートの支出を ${docs.length}件（予算項目ごと）登録しました`);
    res.redirect('/finance/list');
  } catch (err) {
    console.error('レシート保存エラー:', err);
    req.flash('error', 'レシート支出の保存中にエラーが発生しました');
    res.redirect('/finance/receipt/new');
  }
});

module.exports = router;
