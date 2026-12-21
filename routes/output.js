const express = require('express');
const router = express.Router();
const { buildPaymentSearchOptions } = require('../Utils/paymentSearchOptions');
const { isGroupServiceEnabled } = require('../Utils/groupServices');
const catchAsync = require('../Utils/catchAsync');
const Finance = require('../models/finance');
const { groupFinanceRows } = require('../Utils/financeReceiptGroups');
const mongoose = require('mongoose');
const path = require('path');
const fs = require('fs');
const methodOverride = require('method-override');
const FinanceUser = require('../models/users');
const FinanceExBudget = require('../models/finance_ex_budget');
const FinanceExBudgetPersonal = require('../models/finance_ex_budget_personal');
const FinanceMonthlyCalendar = require('../models/finance_monthly_calendar');
const FinanceMonthlyReflection = require('../models/finance_monthly_reflection');
const FinancePaymentTypeCheck = require('../models/finance_payment_type_check');
const FinanceItemCategoryGroup = require('../models/finance_item_category_group');
const Group = require('../models/groups');
const dashboardController = require('../controllers/dashboardController');
const Items = require('../models/finance_items');
const PersonalItem = require('../models/finance_items_personal');
const PaymentItem = require('../models/paymentItems');
const {
  normalizeFiscalStartMonth,
  getFiscalYearForDate,
  getFiscalYearRange,
  getFiscalMonths,
  getFiscalMonthIndex
} = require('../Utils/fiscalYear');

const ExcelJS = require('exceljs');
const { sortYearlyExpenseItems, applyYearlyExpenseItemBorders } = require('../Utils/yearlyExpenseOrder');
const { isLoggedIn, logAction } = require('../middleware');

const resolveDashboardTagSummary = (req, key) => {
  if (!req.session.dashboardTagSummary) {
    req.session.dashboardTagSummary = {};
  }

  if (Object.prototype.hasOwnProperty.call(req.query, 'tagSummary')) {
    const rawValue = req.query.tagSummary;
    const enabled = Array.isArray(rawValue) ? rawValue.includes('1') : rawValue === '1';
    req.session.dashboardTagSummary[key] = enabled;
    return enabled;
  }

  return req.session.dashboardTagSummary[key] === true;
};

const resolveDashboardCategorySummary = (req, key) => {
  if (!req.session.dashboardCategorySummary) req.session.dashboardCategorySummary = {};
  if (Object.prototype.hasOwnProperty.call(req.query, 'categorySummary')) {
    const rawValue = req.query.categorySummary;
    const enabled = Array.isArray(rawValue) ? rawValue.includes('1') : rawValue === '1';
    req.session.dashboardCategorySummary[key] = enabled;
    return enabled;
  }
  return req.session.dashboardCategorySummary[key] === true;
};

const fetchExpenseCategoryGroups = (groupId, year) => FinanceItemCategoryGroup.find({
  group: groupId,
  year: String(year),
  target_type: '支出項目'
}).sort({ display_order: 1, name: 1 }).lean();

const buildMonthlyExpenseCategorySummaries = (groups, expenseItems, cumulativeItems) => {
  const monthMap = new Map((expenseItems || []).map(row => [row.item, row]));
  const cumulativeMap = new Map((cumulativeItems || []).map(row => [row.item, row]));
  return (groups || []).map(group => {
    const itemNames = Array.from(new Set(group.item_names || []));
    const sum = (map, key) => itemNames.reduce((total, item) => total + (Number(map.get(item)?.[key]) || 0), 0);
    return {
      name: group.name,
      itemNames,
      month: { total: sum(monthMap, 'total'), budget: sum(monthMap, 'budget'), diff: sum(monthMap, 'diff') },
      cumulative: { total: sum(cumulativeMap, 'total'), budget: sum(cumulativeMap, 'budget'), diff: sum(cumulativeMap, 'diff') }
    };
  });
};

const buildYearlyExpenseCategorySummaries = (groups, monthlyExpensesDetail, budgetMap) => (
  (groups || []).map(group => {
    const itemNames = Array.from(new Set(group.item_names || []));
    const monthlyTotals = {};
    for (let month = 1; month <= 12; month++) {
      monthlyTotals[month] = itemNames.reduce(
        (total, item) => total + (Number(monthlyExpensesDetail?.[month]?.[item]) || 0), 0
      );
    }
    return {
      name: group.name,
      itemNames,
      budget: itemNames.reduce((total, item) => total + (Number(budgetMap?.[item]) || 0), 0),
      monthlyTotals,
      total: Object.values(monthlyTotals).reduce((sum, value) => sum + value, 0)
    };
  })
);

async function fetchItemsByYear(groupId, year) {
    const yearStr = String(year);
    let items = await Items.find({ group: groupId, year: yearStr });
    if (items.length === 0) {
        items = await Items.find({ group: groupId, year: { $exists: false } });
    }
    return items;
}

const createFinanceSummaryActuals = () => ({
    income: 0,
    deduction: 0,
    saving: 0,
    expense: 0
});

const addFinanceSummaryActual = (actuals, finance) => {
    const amount = Number(finance?.amount) || 0;
    if (finance?.cf === '収入') actuals.income += amount;
    else if (finance?.cf === '控除') actuals.deduction += amount;
    else if (finance?.cf === '貯蓄') actuals.saving += amount;
    else if (finance?.cf === '支出') actuals.expense += amount;
};

const getSummaryBalance = (values) => (
    (Number(values?.income) || 0)
    - (Number(values?.deduction) || 0)
    - (Number(values?.saving) || 0)
    - (Number(values?.expense) || 0)
);

const getOtherBudgetCfKey = (laCf) => {
    const value = String(laCf || '').trim();
    if (value === '収入項目' || value === 'income') return 'income';
    if (value === '控除項目' || value === 'deduction') return 'deduction';
    if (value === '貯蓄項目' || value === 'saving') return 'saving';
    return null;
};

const sumOtherFinanceBudgets = (items) => {
    const budgets = createFinanceSummaryActuals();
    for (const item of items || []) {
        const key = getOtherBudgetCfKey(item?.la_cf ?? item?.cf);
        if (!key) continue;
        budgets[key] += Number(item?.budget) || 0;
    }
    return budgets;
};

const buildMonthlySummaryRows = ({ monthlyActual, cumulativeActual, monthlyBudget, budgetMonthCount }) => {
    const monthCount = Number(budgetMonthCount) || 1;
    const monthlyBalanceActual = getSummaryBalance(monthlyActual);
    const monthlyBalanceBudget = getSummaryBalance(monthlyBudget);
    const cumulativeBudget = {
        income: (Number(monthlyBudget.income) || 0) * monthCount,
        deduction: (Number(monthlyBudget.deduction) || 0) * monthCount,
        saving: (Number(monthlyBudget.saving) || 0) * monthCount,
        expense: (Number(monthlyBudget.expense) || 0) * monthCount
    };
    const cumulativeBalanceActual = getSummaryBalance(cumulativeActual);
    const cumulativeBalanceBudget = getSummaryBalance(cumulativeBudget);
    const makeRow = (label, key, diffType, canReflect = true) => {
        const actual = key === 'balance' ? monthlyBalanceActual : Number(monthlyActual[key]) || 0;
        const budget = key === 'balance' ? monthlyBalanceBudget : Number(monthlyBudget[key]) || 0;
        const cumulative = key === 'balance' ? cumulativeBalanceActual : Number(cumulativeActual[key]) || 0;
        const cumulativeBudgetValue = key === 'balance' ? cumulativeBalanceBudget : Number(cumulativeBudget[key]) || 0;
        return {
            label,
            key,
            reflectionItem: `summary:${key}`,
            canReflect,
            actual,
            budget,
            diff: diffType === 'actual-minus-budget' ? actual - budget : budget - actual,
            cumulative,
            cumulativeBudget: cumulativeBudgetValue,
            cumulativeDiff: diffType === 'actual-minus-budget'
                ? cumulative - cumulativeBudgetValue
                : cumulativeBudgetValue - cumulative
        };
    };

    return [
        makeRow('収入', 'income', 'actual-minus-budget'),
        makeRow('控除', 'deduction', 'budget-minus-actual'),
        makeRow('貯蓄', 'saving', 'actual-minus-budget'),
        makeRow('支出', 'expense', 'budget-minus-actual', false),
        makeRow('収支（収入 - 控除 - 貯蓄 - 支出）', 'balance', 'actual-minus-budget')
    ];
};

const parseJstDateStart = (value) => {
    if (!value) return null;
    const dt = new Date(`${value}T00:00:00+09:00`);
    if (Number.isNaN(dt.getTime())) return null;
    return dt;
};

const parseJstDateEnd = (value) => {
    if (!value) return null;
    const dt = new Date(`${value}T23:59:59.999+09:00`);
    if (Number.isNaN(dt.getTime())) return null;
    return dt;
};

const JST_DAY_FORMATTER = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Tokyo', day: 'numeric' });
const JST_DATE_FORMATTER = new Intl.DateTimeFormat('ja-JP', {
  timeZone: 'Asia/Tokyo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
});
const WEEKDAY_JA = ['日', '月', '火', '水', '木', '金', '土'];

const normalizeCategoryName = (value) => String(value || '').replace(/\s+/g, '').replace(/　/g, '').trim();

const normalizePaymentTypeName = (value) => String(value || '').replace(/\s+/g, '').replace(/　/g, '').trim();

const pad2 = (num) => String(num).padStart(2, '0');

const toDateKey = (year, month, day) => `${year}-${pad2(month)}-${pad2(day)}`;

const dateToKey = (date) => toDateKey(date.getFullYear(), date.getMonth() + 1, date.getDate());

const getNthWeekdayOfMonth = (year, month, weekday, nth) => {
  const firstDay = new Date(year, month - 1, 1).getDay();
  const day = 1 + ((7 + weekday - firstDay) % 7) + (nth - 1) * 7;
  const daysInMonth = new Date(year, month, 0).getDate();
  return day <= daysInMonth ? day : null;
};

const getVernalEquinoxDay = (year) => {
  if (year < 1980 || year > 2099) return 20;
  return Math.floor(20.8431 + 0.242194 * (year - 1980) - Math.floor((year - 1980) / 4));
};

const getAutumnalEquinoxDay = (year) => {
  if (year < 1980 || year > 2099) return 23;
  return Math.floor(23.2488 + 0.242194 * (year - 1980) - Math.floor((year - 1980) / 4));
};

const setHoliday = (holidayMap, year, month, day, name) => {
  const daysInMonth = new Date(year, month, 0).getDate();
  if (!day || day < 1 || day > daysInMonth) return;
  holidayMap.set(toDateKey(year, month, day), name);
};

const buildJapaneseHolidayMap = (year) => {
  const holidayMap = new Map();

  setHoliday(holidayMap, year, 1, 1, '元日');

  if (year >= 2000) {
    setHoliday(holidayMap, year, 1, getNthWeekdayOfMonth(year, 1, 1, 2), '成人の日');
  } else {
    setHoliday(holidayMap, year, 1, 15, '成人の日');
  }

  if (year >= 1967) {
    setHoliday(holidayMap, year, 2, 11, '建国記念の日');
  }

  if (year >= 2020) {
    setHoliday(holidayMap, year, 2, 23, '天皇誕生日');
  } else if (year >= 1989 && year <= 2018) {
    setHoliday(holidayMap, year, 12, 23, '天皇誕生日');
  } else if (year >= 1949 && year <= 1988) {
    setHoliday(holidayMap, year, 4, 29, '天皇誕生日');
  }

  setHoliday(holidayMap, year, 3, getVernalEquinoxDay(year), '春分の日');

  if (year >= 2007) {
    setHoliday(holidayMap, year, 4, 29, '昭和の日');
  } else if (year >= 1989) {
    setHoliday(holidayMap, year, 4, 29, 'みどりの日');
  }

  setHoliday(holidayMap, year, 5, 3, '憲法記念日');
  if (year >= 2007) {
    setHoliday(holidayMap, year, 5, 4, 'みどりの日');
  }
  setHoliday(holidayMap, year, 5, 5, 'こどもの日');

  if (year === 2020) {
    setHoliday(holidayMap, year, 7, 23, '海の日');
  } else if (year === 2021) {
    setHoliday(holidayMap, year, 7, 22, '海の日');
  } else if (year >= 2003) {
    setHoliday(holidayMap, year, 7, getNthWeekdayOfMonth(year, 7, 1, 3), '海の日');
  } else if (year >= 1996) {
    setHoliday(holidayMap, year, 7, 20, '海の日');
  }

  if (year === 2020) {
    setHoliday(holidayMap, year, 8, 10, '山の日');
  } else if (year === 2021) {
    setHoliday(holidayMap, year, 8, 8, '山の日');
  } else if (year >= 2016) {
    setHoliday(holidayMap, year, 8, 11, '山の日');
  }

  if (year >= 2003) {
    setHoliday(holidayMap, year, 9, getNthWeekdayOfMonth(year, 9, 1, 3), '敬老の日');
  } else if (year >= 1966) {
    setHoliday(holidayMap, year, 9, 15, '敬老の日');
  }

  setHoliday(holidayMap, year, 9, getAutumnalEquinoxDay(year), '秋分の日');

  if (year === 2020) {
    setHoliday(holidayMap, year, 7, 24, 'スポーツの日');
  } else if (year === 2021) {
    setHoliday(holidayMap, year, 7, 23, 'スポーツの日');
  } else if (year >= 2022) {
    setHoliday(holidayMap, year, 10, getNthWeekdayOfMonth(year, 10, 1, 2), 'スポーツの日');
  } else if (year >= 2000) {
    setHoliday(holidayMap, year, 10, getNthWeekdayOfMonth(year, 10, 1, 2), '体育の日');
  } else if (year >= 1966) {
    setHoliday(holidayMap, year, 10, 10, '体育の日');
  }

  setHoliday(holidayMap, year, 11, 3, '文化の日');
  setHoliday(holidayMap, year, 11, 23, '勤労感謝の日');

  if (year === 1990) {
    setHoliday(holidayMap, year, 11, 12, '即位礼正殿の儀');
  }
  if (year === 2019) {
    setHoliday(holidayMap, year, 5, 1, '天皇の即位の日');
    setHoliday(holidayMap, year, 10, 22, '即位礼正殿の儀');
  }

  if (year >= 1986) {
    for (let dt = new Date(year, 0, 2); dt <= new Date(year, 11, 30); dt.setDate(dt.getDate() + 1)) {
      const key = dateToKey(dt);
      if (holidayMap.has(key)) continue;
      const prev = new Date(dt);
      prev.setDate(prev.getDate() - 1);
      const next = new Date(dt);
      next.setDate(next.getDate() + 1);
      if (prev.getFullYear() !== year || next.getFullYear() !== year) continue;
      if (holidayMap.has(dateToKey(prev)) && holidayMap.has(dateToKey(next))) {
        holidayMap.set(key, '国民の休日');
      }
    }
  }

  if (year >= 1973) {
    const keys = Array.from(holidayMap.keys()).sort();
    for (const key of keys) {
      const [y, m, d] = key.split('-').map(Number);
      const holidayDate = new Date(y, m - 1, d);
      if (holidayDate.getDay() !== 0) continue;
      const substitute = new Date(holidayDate);
      do {
        substitute.setDate(substitute.getDate() + 1);
      } while (holidayMap.has(dateToKey(substitute)));
      if (substitute.getFullYear() === year) {
        holidayMap.set(dateToKey(substitute), '振替休日');
      }
    }
  }

  return holidayMap;
};

const getJstDay = (value) => {
  const dt = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(dt.getTime())) return null;
  const day = Number(JST_DAY_FORMATTER.format(dt));
  return Number.isInteger(day) ? day : null;
};

const createCalendarBucket = () => ({
  contents: [],
  contentLinks: [],
  contentText: '',
  amount: 0
});

const joinTexts = (values) => {
  const ordered = [];
  for (const raw of values || []) {
    const text = String(raw || '').trim();
    if (!text) continue;
    ordered.push(text);
  }
  return ordered.join(', ');
};

const joinUniqueTexts = (values) => {
  const seen = new Set();
  const ordered = [];
  for (const raw of values || []) {
    const text = String(raw || '').trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    ordered.push(text);
  }
  return ordered.join(', ');
};

const createCalendarDayRow = (year, month, day) => ({
  day,
  weekday: WEEKDAY_JA[new Date(year, month - 1, day).getDay()],
  memos: [],
  plannedNote: '',
  memoText: '',
  holidayName: '',
  dayToneClass: '',
  cashTopupAmount: 0,
  cashAmount: 0,
  nonCashAmount: 0,
  cashUsedAmount: 0,
  cashBalance: 0,
  income: createCalendarBucket(),
  deduction: createCalendarBucket(),
  otherExpense: createCalendarBucket()
});

const CATEGORY_GROUP_TYPE_META = {
  '収入項目': { cf: '収入', field: 'income_item' },
  '支出項目': { cf: '支出', field: 'expense_item' },
  '控除項目': { cf: '控除', field: 'dedu_item' },
  '貯蓄項目': { cf: '貯蓄', field: 'saving_item' }
};

const buildCalendarCategoryGroups = (groups = []) => (
  groups
    .map((group) => {
      const meta = CATEGORY_GROUP_TYPE_META[group?.target_type];
      const itemNames = Array.isArray(group?.item_names) ? group.item_names : [];
      const itemSet = new Set(itemNames.map((name) => normalizeCategoryName(name)).filter(Boolean));
      if (!meta || !group?.name || itemSet.size === 0) return null;
      return {
        id: String(group._id),
        name: String(group.name || '').trim(),
        targetType: group.target_type,
        cf: meta.cf,
        field: meta.field,
        itemSet
      };
    })
    .filter(Boolean)
);

const isEntryInCalendarCategoryGroup = (entry, categoryGroups = []) => (
  categoryGroups.some((group) => {
    if (entry?.cf !== group.cf) return false;
    const entryItemName = normalizeCategoryName(entry?.[group.field]);
    return entryItemName && group.itemSet.has(entryItemName);
  })
);

const getEntryLabel = (entry, fallbackField) => {
  const content = String(entry?.content || '').trim();
  if (content) {
    return content.replace(/\s+/g, ' ');
  }
  const fallback = String(entry?.[fallbackField] || '').trim();
  return fallback;
};

const addEntryToBucket = (bucket, entry, fallbackField) => {
  const amount = Number(entry?.amount) || 0;
  bucket.amount += amount;
  const label = getEntryLabel(entry, fallbackField);
  if (label) {
    bucket.contents.push(label);
    const category = String(entry?.[fallbackField] || '').trim();
    const dateKey = formatJstDate(entry?.date);
    if (category && dateKey) {
      const params = new URLSearchParams({
        scope: 'group',
        cf: String(entry?.cf || '').trim(),
        category,
        date_from: dateKey,
        date_to: dateKey,
        limit: '100'
      });
      bucket.contentLinks.push({
        label,
        href: `/finance/list?${params.toString()}`
      });
    }
  }
};

const finalizeCalendarBucket = (bucket) => {
  bucket.contentText = joinUniqueTexts(bucket.contents);
  const seen = new Set();
  bucket.contentLinks = (bucket.contentLinks || []).filter((link) => {
    const key = `${link.href}::${link.label}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return bucket;
};

const summarizeCalendarRows = (rows) => {
  const summary = rows.reduce((acc, row) => {
    acc.incomeAmount += row.income.amount;
    acc.deductionAmount += row.deduction.amount;
    acc.otherExpenseAmount += row.otherExpense.amount;
    (row.categoryGroupBuckets || []).forEach((groupBucket, index) => {
      acc.categoryGroupAmounts[index] = (acc.categoryGroupAmounts[index] || 0) + groupBucket.bucket.amount;
      if (groupBucket.targetType === '支出項目') {
        acc.categoryGroupExpenseAmount += groupBucket.bucket.amount;
      }
    });
    acc.cashAmount += row.cashAmount;
    acc.nonCashAmount += row.nonCashAmount;
    acc.cashUsedAmount += row.cashUsedAmount;
    return acc;
  }, {
    incomeAmount: 0,
    deductionAmount: 0,
    otherExpenseAmount: 0,
    categoryGroupAmounts: [],
    categoryGroupExpenseAmount: 0,
    cashAmount: 0,
    nonCashAmount: 0,
    cashUsedAmount: 0,
    cashBalance: 0,
    balance: 0
  });

  summary.balance =
    summary.incomeAmount
    - summary.deductionAmount
    - summary.categoryGroupExpenseAmount
    - summary.otherExpenseAmount;

  return summary;
};

const buildMonthlyCalendarData = async ({ groupId, ymRaw }) => {
  const { year, month } = parseYearMonth(ymRaw, new Date());

  const start = new Date(year, month - 1, 1, 0, 0, 0, 0);
  const end = new Date(year, month, 1, 0, 0, 0, 0);
  const daysInMonth = new Date(year, month, 0).getDate();
  const activeGroup = await Group.findById(groupId).select('group_name financeWalletManagementEnabled financeFiscalStartMonth').lean();
  const groupName = activeGroup?.group_name || 'グループ';
  const walletManagementEnabled = activeGroup?.financeWalletManagementEnabled === true;
  const fiscalStartMonth = normalizeFiscalStartMonth(activeGroup?.financeFiscalStartMonth);
  const targetFiscalYear = String(getFiscalYearForDate(start, fiscalStartMonth) ?? year);

  const [finances, configuredCategoryGroups] = await Promise.all([
    Finance.find({
      group: groupId,
      date: { $gte: start, $lt: end }
    })
      .select('date day cf content memo amount payment_type income_item dedu_item saving_item expense_item')
      .lean(),
    FinanceItemCategoryGroup.find({
      group: groupId,
      year: targetFiscalYear,
      show_in_monthly_calendar: true
    }).sort({ display_order: 1, name: 1 }).lean()
  ]);
  const calendarCategoryGroups = buildCalendarCategoryGroups(configuredCategoryGroups);

  const dayRows = Array.from(
    { length: daysInMonth },
    (_, idx) => createCalendarDayRow(year, month, idx + 1)
  );
  dayRows.forEach((row) => {
    row.categoryGroupBuckets = calendarCategoryGroups.map((group) => ({
      id: group.id,
      name: group.name,
      targetType: group.targetType,
      bucket: createCalendarBucket()
    }));
  });

  const holidayMap = buildJapaneseHolidayMap(year);
  const calendarSetting = await FinanceMonthlyCalendar.findOne({ group: groupId, year, month }).lean();
  const carryCash = walletManagementEnabled ? (Number(calendarSetting?.carryCash) || 0) : 0;
  const plannedMemoMap = new Map();
  (calendarSetting?.plannedMemos || []).forEach((planned) => {
    const day = normalizeCalendarDay(planned?.day);
    if (!day || day > daysInMonth) return;
    plannedMemoMap.set(day, {
      note: String(planned?.note || '').trim(),
      cashTopup: walletManagementEnabled ? (Number(planned?.cashTopup) || 0) : 0
    });
  });

  for (const entry of finances) {
    const dayFromDate = getJstDay(entry.date);
    const day = Number.isInteger(dayFromDate) ? dayFromDate : Number(entry.day);
    if (!Number.isInteger(day) || day < 1 || day > daysInMonth) continue;
    const row = dayRows[day - 1];
    const memoText = String(entry.memo || '').trim();
    if (memoText) {
      row.memos.push(memoText);
    }
    const entryAmount = Number(entry.amount) || 0;
    const paymentType = normalizePaymentTypeName(entry.payment_type);
    if (entry.cf === '支出') {
      if (paymentType === '現金') {
        row.cashAmount += entryAmount;
        row.cashUsedAmount += entryAmount;
      } else {
        row.nonCashAmount += entryAmount;
      }
    }

    if (entry.cf === '収入') {
      addEntryToBucket(row.income, entry, 'income_item');
    } else if (entry.cf === '控除') {
      addEntryToBucket(row.deduction, entry, 'dedu_item');
    } else if (entry.cf === '支出') {
      const isGroupedForCalendar = isEntryInCalendarCategoryGroup(entry, calendarCategoryGroups);
      if (!isGroupedForCalendar) {
        addEntryToBucket(row.otherExpense, entry, 'expense_item');
      }
    }

    calendarCategoryGroups.forEach((group, index) => {
      if (entry.cf !== group.cf) return;
      const entryItemName = normalizeCategoryName(entry[group.field]);
      if (!group.itemSet.has(entryItemName)) return;
      addEntryToBucket(row.categoryGroupBuckets[index].bucket, entry, group.field);
    });
  }

  dayRows.forEach((row) => {
    const planned = plannedMemoMap.get(row.day) || { note: '', cashTopup: 0 };
    row.plannedNote = planned.note;
    row.cashTopupAmount = planned.cashTopup;
    row.holidayName = holidayMap.get(toDateKey(year, month, row.day)) || '';
    if (row.holidayName || row.weekday === '日') {
      row.dayToneClass = 'is-sunday-holiday';
    } else if (row.weekday === '土') {
      row.dayToneClass = 'is-saturday';
    } else {
      row.dayToneClass = '';
    }

    const transactionMemoText = joinTexts(row.memos);
    const memoParts = [];
    if (row.holidayName) memoParts.push(row.holidayName);
    if (row.plannedNote) memoParts.push(row.plannedNote);
    if (walletManagementEnabled && row.cashTopupAmount) memoParts.push(`現金追加 +${row.cashTopupAmount.toLocaleString()}`);
    if (transactionMemoText) memoParts.push(transactionMemoText);
    row.memoText = memoParts.join(', ');

    finalizeCalendarBucket(row.income);
    finalizeCalendarBucket(row.deduction);
    (row.categoryGroupBuckets || []).forEach((groupBucket) => finalizeCalendarBucket(groupBucket.bucket));
    finalizeCalendarBucket(row.otherExpense);
  });

  let runningCash = carryCash;
  dayRows.forEach((row) => {
    runningCash += row.cashTopupAmount;
    runningCash -= row.cashUsedAmount;
    row.cashBalance = runningCash;
  });

  const subtotalRows = dayRows.filter((row) => row.day <= 15);
  const latterSubtotalRows = dayRows.filter((row) => row.day >= 16);
  const subtotal = summarizeCalendarRows(subtotalRows);
  const latterSubtotal = summarizeCalendarRows(latterSubtotalRows);
  const total = summarizeCalendarRows(dayRows);
  subtotal.cashBalance = subtotalRows.length > 0
    ? subtotalRows[subtotalRows.length - 1].cashBalance
    : carryCash;
  latterSubtotal.cashBalance = latterSubtotalRows.length > 0
    ? latterSubtotalRows[latterSubtotalRows.length - 1].cashBalance
    : subtotal.cashBalance;
  total.cashBalance = dayRows.length > 0
    ? dayRows[dayRows.length - 1].cashBalance
    : carryCash;

  return {
    year,
    month,
    ymValue: `${year}-${String(month).padStart(2, '0')}`,
    titlePrefix: `${groupName}`,
    carryCash,
    dayRows,
    subtotal,
    latterSubtotal,
    total,
    calendarCategoryGroups,
    walletManagementEnabled
  };
};

const CALENDAR_EXCEL_COLORS = {
  toolbar: 'FF44616D',
  headerDefault: 'FFD8E2EA',
  headerMain: 'FFBFD6EE',
  white: 'FFFFFFFF',
  saturday: 'FFEAF4FF',
  sundayHoliday: 'FFFDECEC',
  midTotal: 'FFEEF3F7',
  monthTotal: 'FFDBE6EF',
  today: 'FFDFF3DF',
  payment: 'FFF5DEB3',
  border: 'FF6A757D',
  text: 'FF17222A'
};

const fill = (argb) => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });
const thinBorder = {
  top: { style: 'thin', color: { argb: CALENDAR_EXCEL_COLORS.border } },
  left: { style: 'thin', color: { argb: CALENDAR_EXCEL_COLORS.border } },
  bottom: { style: 'thin', color: { argb: CALENDAR_EXCEL_COLORS.border } },
  right: { style: 'thin', color: { argb: CALENDAR_EXCEL_COLORS.border } }
};

const buildCalendarExcelColumns = ({ calendarCategoryGroups = [], walletManagementEnabled }) => {
  const columns = [
    { key: 'day', title: '日', width: 6, headerFill: CALENDAR_EXCEL_COLORS.white },
    { key: 'weekday', title: '曜', width: 6, headerFill: CALENDAR_EXCEL_COLORS.white },
    { key: 'memo', title: 'メモ', width: 28, headerFill: CALENDAR_EXCEL_COLORS.white },
    { key: 'incomeContent', group: '収入', sub: '内容', width: 28, headerFill: CALENDAR_EXCEL_COLORS.headerMain },
    { key: 'incomeAmount', group: '収入', sub: '金額', width: 13, headerFill: CALENDAR_EXCEL_COLORS.headerMain, numeric: true },
    { key: 'deductionContent', group: '控除', sub: '内容', width: 28, headerFill: CALENDAR_EXCEL_COLORS.headerMain },
    { key: 'deductionAmount', group: '控除', sub: '金額', width: 13, headerFill: CALENDAR_EXCEL_COLORS.headerMain, numeric: true }
  ];

  calendarCategoryGroups.forEach((group, index) => {
    columns.push(
      { key: `category${index}Content`, group: group.name, sub: '内容', width: 28, headerFill: CALENDAR_EXCEL_COLORS.headerDefault },
      { key: `category${index}Amount`, group: group.name, sub: '金額', width: 13, headerFill: CALENDAR_EXCEL_COLORS.headerDefault, numeric: true }
    );
  });

  columns.push(
    { key: 'otherContent', group: 'それ以外', sub: '内容', width: 28, headerFill: CALENDAR_EXCEL_COLORS.headerDefault },
    { key: 'otherAmount', group: 'それ以外', sub: '金額', width: 13, headerFill: CALENDAR_EXCEL_COLORS.headerDefault, numeric: true },
    { key: 'balance', title: '収支', width: 13, headerFill: CALENDAR_EXCEL_COLORS.headerMain, bodyFill: CALENDAR_EXCEL_COLORS.headerMain, numeric: true },
    { key: 'cashAmount', group: '支払種別計', sub: '現金', width: 13, headerFill: CALENDAR_EXCEL_COLORS.payment, numeric: true },
    { key: 'nonCashAmount', group: '支払種別計', sub: '現金以外', width: 13, headerFill: CALENDAR_EXCEL_COLORS.payment, numeric: true }
  );

  if (walletManagementEnabled) {
    columns.push({
      key: 'cashBalance',
      title: '現金残',
      width: 13,
      headerFill: CALENDAR_EXCEL_COLORS.payment,
      bodyFill: CALENDAR_EXCEL_COLORS.payment,
      numeric: true
    });
  }

  return columns;
};

const exportMonthlyCalendarWorkbook = async (calendarData, todayJst) => {
  const {
    year,
    month,
    ymValue,
    titlePrefix,
    carryCash,
    dayRows,
    subtotal,
    latterSubtotal,
    total,
    calendarCategoryGroups,
    walletManagementEnabled
  } = calendarData;

  const columns = buildCalendarExcelColumns({ calendarCategoryGroups, walletManagementEnabled });
  const todayJstParts = getJstTodayParts();
  const todayDay = (year === todayJstParts.year && month === todayJstParts.month)
    ? todayJstParts.day
    : null;
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'accountbook';
  workbook.created = new Date();
  const sheet = workbook.addWorksheet('月次カレンダー集計', {
    views: [{ state: 'frozen', ySplit: 5, xSplit: 3, showGridLines: false }]
  });
  sheet.properties.defaultRowHeight = 18;

  columns.forEach((col, index) => {
    sheet.getColumn(index + 1).width = col.width;
  });

  const lastCol = columns.length;
  sheet.mergeCells(1, 1, 1, lastCol);
  const titleCell = sheet.getCell(1, 1);
  titleCell.value = `${titlePrefix} 月次カレンダー集計`;
  titleCell.fill = fill(CALENDAR_EXCEL_COLORS.toolbar);
  titleCell.font = { name: 'Meiryo UI', size: 16, bold: true, color: { argb: 'FFFFFFFF' } };
  titleCell.alignment = { horizontal: 'center', vertical: 'middle' };
  sheet.getRow(1).height = 20;

  sheet.mergeCells(2, 1, 2, 3);
  sheet.getCell(2, 1).value = `${year}年 ${month}月`;
  sheet.getCell(2, 1).font = { name: 'Meiryo UI', size: 12, bold: true, color: { argb: 'FFFFFFFF' } };
  sheet.getCell(2, 1).fill = fill(CALENDAR_EXCEL_COLORS.toolbar);
  sheet.getCell(2, 1).alignment = { horizontal: 'left', vertical: 'middle' };

  for (let colNumber = 4; colNumber <= lastCol; colNumber += 1) {
    sheet.getCell(2, colNumber).fill = fill(CALENDAR_EXCEL_COLORS.toolbar);
  }
  sheet.getCell(2, lastCol).value = `作成日: ${todayJst}`;
  sheet.getCell(2, lastCol).font = { name: 'Meiryo UI', size: 10, color: { argb: 'FFFFFFFF' } };
  sheet.getCell(2, lastCol).fill = fill(CALENDAR_EXCEL_COLORS.toolbar);
  sheet.getCell(2, lastCol).alignment = { horizontal: 'right', vertical: 'middle' };
  sheet.getRow(2).height = 22;

  if (walletManagementEnabled) {
    sheet.getCell(3, 1).value = `繰越現金: ${Number(carryCash || 0).toLocaleString()}円`;
  } else {
    sheet.getCell(3, 1).value = '';
  }
  sheet.getCell(3, 1).font = { name: 'Meiryo UI', size: 10, bold: true };
  sheet.mergeCells(3, 1, 3, Math.min(3, lastCol));

  const headerTopRow = 4;
  const headerSubRow = 5;
  columns.forEach((col, index) => {
    const colNumber = index + 1;
    const topCell = sheet.getCell(headerTopRow, colNumber);
    const subCell = sheet.getCell(headerSubRow, colNumber);
    const headerFill = col.headerFill || CALENDAR_EXCEL_COLORS.headerDefault;
    topCell.fill = fill(headerFill);
    subCell.fill = fill(headerFill);
    topCell.font = { name: 'Meiryo UI', size: 10, bold: true, color: { argb: CALENDAR_EXCEL_COLORS.text } };
    subCell.font = { name: 'Meiryo UI', size: 10, bold: true, color: { argb: CALENDAR_EXCEL_COLORS.text } };
    topCell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    subCell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    topCell.border = thinBorder;
    subCell.border = thinBorder;

    if (col.title) {
      topCell.value = col.title;
      sheet.mergeCells(headerTopRow, colNumber, headerSubRow, colNumber);
    } else {
      topCell.value = col.group;
      subCell.value = col.sub;
    }
  });

  for (let index = 0; index < columns.length; index += 1) {
    const col = columns[index];
    if (!col.group) continue;
    const startCol = index + 1;
    const endCol = startCol + 1;
    sheet.mergeCells(headerTopRow, startCol, headerTopRow, endCol);
    index += 1;
  }
  sheet.getRow(headerTopRow).height = 22;
  sheet.getRow(headerSubRow).height = 20;

  const setRowValues = (rowNumber, values, rowFill, options = {}) => {
    columns.forEach((col, index) => {
      const cell = sheet.getCell(rowNumber, index + 1);
      const value = values[col.key];
      cell.value = value === 0 && !col.numeric ? '' : value;
      const cellFill = options.forceRowFill
        ? (rowFill || CALENDAR_EXCEL_COLORS.white)
        : (col.bodyFill || rowFill || CALENDAR_EXCEL_COLORS.white);
      cell.fill = fill(cellFill);
      cell.font = { name: 'Meiryo UI', size: options.fontSize || 9, bold: options.bold === true, color: { argb: CALENDAR_EXCEL_COLORS.text } };
      cell.border = thinBorder;
      cell.alignment = {
        horizontal: col.numeric ? 'right' : (col.key === 'day' || col.key === 'weekday' ? 'center' : 'left'),
        vertical: 'middle',
        wrapText: !col.numeric
      };
      if (col.numeric) {
        cell.numFmt = '#,##0';
      }
    });
  };

  const buildDayValues = (row) => {
    const values = {
      day: row.day,
      weekday: row.weekday,
      memo: row.memoText || '',
      incomeContent: row.income.contentText || '',
      incomeAmount: row.income.amount || '',
      deductionContent: row.deduction.contentText || '',
      deductionAmount: row.deduction.amount || '',
      otherContent: row.otherExpense.contentText || '',
      otherAmount: row.otherExpense.amount || '',
      balance: '',
      cashAmount: row.cashAmount || '',
      nonCashAmount: row.nonCashAmount || '',
      cashBalance: walletManagementEnabled ? row.cashBalance : ''
    };
    (row.categoryGroupBuckets || []).forEach((groupBucket, index) => {
      values[`category${index}Content`] = groupBucket.bucket.contentText || '';
      values[`category${index}Amount`] = groupBucket.bucket.amount || '';
    });
    return values;
  };

  const buildSummaryValues = (label, summary) => {
    const values = {
      day: label,
      weekday: '',
      memo: '',
      incomeContent: '',
      incomeAmount: summary.incomeAmount || 0,
      deductionContent: '',
      deductionAmount: summary.deductionAmount || 0,
      otherContent: '',
      otherAmount: summary.otherExpenseAmount || 0,
      balance: summary.balance || 0,
      cashAmount: summary.cashAmount || 0,
      nonCashAmount: summary.nonCashAmount || 0,
      cashBalance: walletManagementEnabled ? summary.cashBalance : ''
    };
    (calendarCategoryGroups || []).forEach((group, index) => {
      values[`category${index}Content`] = '';
      values[`category${index}Amount`] = Number(summary.categoryGroupAmounts?.[index] || 0);
    });
    return values;
  };

  let excelRow = 6;
  dayRows.forEach((dayRow) => {
    const isToday = todayDay === dayRow.day;
    const rowFill = isToday
      ? CALENDAR_EXCEL_COLORS.today
      : dayRow.dayToneClass === 'is-sunday-holiday'
      ? CALENDAR_EXCEL_COLORS.sundayHoliday
      : dayRow.dayToneClass === 'is-saturday'
        ? CALENDAR_EXCEL_COLORS.saturday
        : CALENDAR_EXCEL_COLORS.white;
    setRowValues(excelRow, buildDayValues(dayRow), rowFill, { forceRowFill: isToday, fontSize: 12 });
    sheet.getRow(excelRow).height = 37;
    excelRow += 1;

    if (dayRow.day === 15) {
      setRowValues(excelRow, buildSummaryValues('小計（1〜15日）', subtotal), CALENDAR_EXCEL_COLORS.midTotal, { forceRowFill: true, fontSize: 16, bold: true });
      sheet.mergeCells(excelRow, 1, excelRow, 3);
      sheet.getCell(excelRow, 1).alignment = { horizontal: 'center', vertical: 'middle' };
      excelRow += 1;
    }
  });

  setRowValues(excelRow, buildSummaryValues('小計（16〜31日）', latterSubtotal), CALENDAR_EXCEL_COLORS.midTotal, { forceRowFill: true, fontSize: 16, bold: true });
  sheet.mergeCells(excelRow, 1, excelRow, 3);
  sheet.getCell(excelRow, 1).alignment = { horizontal: 'center', vertical: 'middle' };
  excelRow += 1;

  setRowValues(excelRow, buildSummaryValues('合計', total), CALENDAR_EXCEL_COLORS.monthTotal, { forceRowFill: true, fontSize: 16, bold: true });
  sheet.mergeCells(excelRow, 1, excelRow, 3);
  sheet.getCell(excelRow, 1).alignment = { horizontal: 'center', vertical: 'middle' };

  sheet.eachRow((row, rowNumber) => {
    if (rowNumber < 4) return;
    row.eachCell({ includeEmpty: true }, (cell) => {
      if (!cell.border) cell.border = thinBorder;
    });
  });

  sheet.pageSetup = {
    orientation: 'landscape',
    paperSize: 8,
    fitToPage: true,
    fitToWidth: 1,
    fitToHeight: 1,
    horizontalCentered: true,
    margins: {
      left: 0.2,
      right: 0.2,
      top: 0.25,
      bottom: 0.25,
      header: 0,
      footer: 0
    }
  };

  return workbook;
};

const parseYearMonth = (ymRaw, fallbackDate = new Date()) => {
  let year = fallbackDate.getFullYear();
  let month = fallbackDate.getMonth() + 1;
  if (typeof ymRaw === 'string') {
    const matched = ymRaw.match(/^(\d{4})-(\d{1,2})$/);
    if (matched) {
      const parsedYear = Number(matched[1]);
      const parsedMonth = Number(matched[2]);
      if (Number.isInteger(parsedYear) && parsedMonth >= 1 && parsedMonth <= 12) {
        year = parsedYear;
        month = parsedMonth;
      }
    }
  }
  return { year, month };
};

const formatJstDate = (value) => {
  const dt = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(dt.getTime())) return '';
  return JST_DATE_FORMATTER.format(dt).replace(/\//g, '-');
};

const getFinanceCategoryLabel = (finance) => {
  const cf = String(finance?.cf || '').trim();
  if (cf === '支出') return String(finance?.expense_item || '').trim();
  if (cf === '収入') return String(finance?.income_item || '').trim();
  if (cf === '控除') return String(finance?.dedu_item || '').trim();
  if (cf === '貯蓄') return String(finance?.saving_item || '').trim();
  return '';
};

const normalizeCalendarDay = (value) => {
  const day = Number(value);
  if (!Number.isInteger(day) || day < 1 || day > 31) return null;
  return day;
};

const getJstTodayParts = (baseDate = new Date()) => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Tokyo',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric'
  }).formatToParts(baseDate);

  const getPart = (type) => Number(parts.find((p) => p.type === type)?.value || 0);
  return {
    year: getPart('year'),
    month: getPart('month'),
    day: getPart('day')
  };
};

function resolveYearlySummaryPeriod(rawYear, rawMonth, fiscalStartMonth = 1, baseDate = new Date()) {
    const today = getJstTodayParts(baseDate);
    const previousMonthDate = new Date(Date.UTC(today.year, today.month - 2, 1));
    const defaultMonth = previousMonthDate.getUTCMonth() + 1;
    const defaultCalendarYear = previousMonthDate.getUTCFullYear();
    const defaultYear = getFiscalYearForDate(
        new Date(defaultCalendarYear, defaultMonth - 1, 1),
        fiscalStartMonth
    ) ?? defaultCalendarYear;

    const parsedYear = Number.parseInt(rawYear, 10);
    const parsedMonth = Number.parseInt(rawMonth, 10);
    const year = Number.isInteger(parsedYear) ? parsedYear : defaultYear;
    const selectedMonth = Number.isInteger(parsedMonth) && parsedMonth >= 1 && parsedMonth <= 12
        ? parsedMonth
        : defaultMonth;
    const allFiscalMonths = getFiscalMonths(fiscalStartMonth);
    const selectedMonthIndex = allFiscalMonths.indexOf(selectedMonth);
    const budgetMonthCount = selectedMonthIndex >= 0 ? selectedMonthIndex + 1 : 1;
    const fullFiscalRange = getFiscalYearRange(year, fiscalStartMonth);
    const end = new Date(
        fullFiscalRange.start.getFullYear(),
        fullFiscalRange.start.getMonth() + budgetMonthCount,
        1
    );

    return {
        year,
        selectedMonth,
        defaultYear,
        fiscalRange: { start: fullFiscalRange.start, end },
        fiscalMonths: allFiscalMonths.slice(0, budgetMonthCount),
        monthOptions: allFiscalMonths,
        budgetMonthCount
    };
}

function getMonthlyCumulativeMeta(calendarYear, calendarMonth, fiscalStartMonth = 1) {
    const selectedDate = new Date(calendarYear, calendarMonth - 1, 1, 0, 0, 0, 0);
    const fiscalYear = getFiscalYearForDate(selectedDate, fiscalStartMonth) ?? calendarYear;
    const fiscalRange = getFiscalYearRange(fiscalYear, fiscalStartMonth);
    const endOfSelectedMonth = new Date(calendarYear, calendarMonth, 0, 23, 59, 59, 999);
    const budgetMonthCount = (getFiscalMonthIndex(calendarMonth, fiscalStartMonth) ?? 0) + 1;
    const label = `${fiscalRange.start.getFullYear()}年${fiscalRange.start.getMonth() + 1}月〜${endOfSelectedMonth.getFullYear()}年${endOfSelectedMonth.getMonth() + 1}月`;

    return {
        fiscalYear,
        start: fiscalRange.start,
        end: endOfSelectedMonth,
        budgetMonthCount,
        label
    };
}

async function getGroupFiscalStartMonth(groupId) {
    if (!groupId) return 1;
    const group = await Group.findById(groupId).select('financeFiscalStartMonth');
    return normalizeFiscalStartMonth(group?.financeFiscalStartMonth);
}

const formatBudgetRatePercentValue = (total, budget) => {
    const budgetValue = Number(budget) || 0;
    if (!budgetValue) return null;
    return (Number(total) || 0) / budgetValue;
};

const getBudgetRateToneArgb = (rateValue) => {
    if (rateValue === null) return 'FFFFFFFF';
    const percent = rateValue * 100;
    if (percent < 0 || percent >= 100) return 'FFF8D7DA';
    if (percent < 50) return 'FFD9EAD3';
    if (percent < 85) return 'FFD9EAF7';
    return 'FFFFE5CC';
};

const formatReflectionDateTime = (value) => {
    const dt = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(dt.getTime())) return '';
    return new Intl.DateTimeFormat('ja-JP', {
        timeZone: 'Asia/Tokyo',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit'
    }).format(dt).replace(/\//g, '-');
};

const buildReflectionPayload = (reflection, currentUser) => {
    const currentUserId = currentUser?._id ? currentUser._id.toString() : '';
    const isAdmin = currentUser?.isAdmin === true;
    return {
        id: reflection._id.toString(),
        item: reflection.item,
        comments: (reflection.comments || []).map((comment) => {
            const user = comment.user || {};
            const userId = user._id ? user._id.toString() : String(comment.user || '');
            return {
                id: comment._id.toString(),
                body: comment.body || '',
                authorName: user.displayname || user.username || '未設定',
                authorId: userId,
                createdAt: formatReflectionDateTime(comment.createdAt),
                updatedAt: comment.updatedAt ? formatReflectionDateTime(comment.updatedAt) : '',
                canEdit: isAdmin || (currentUserId && userId === currentUserId)
            };
        })
    };
};

async function buildMonthlyGroupDashboardData(req) {
  const { year, month } = parseYearMonth(req.query.ym, new Date());
  const start = new Date(year, month - 1, 1);
  const end = new Date(year, month, 1);

  const groupId = req.session.activeGroupId;
  const showTagSummary = resolveDashboardTagSummary(req, 'monthly-g');
  const showCategorySummary = resolveDashboardCategorySummary(req, 'monthly-g');
  const fiscalStartMonth = await getGroupFiscalStartMonth(groupId);
  const cumulativeMeta = getMonthlyCumulativeMeta(year, month, fiscalStartMonth);
  const fiscalYear = cumulativeMeta.fiscalYear;

  const finances = await Finance.find({
    group: groupId,
    date: { $gte: start, $lt: end }
  });

  let totalIncome = 0, totalDeduction = 0, totalSaving = 0, totalExpense = 0;
  const monthlyActual = createFinanceSummaryActuals();
  const expenseSummary = {};
  const expenseTagSummary = {};

  for (const f of finances) {
    addFinanceSummaryActual(monthlyActual, f);
    if (f.cf === '収入') totalIncome += f.amount;
    else if (f.cf === '貯蓄') totalSaving += f.amount;
    else if (f.cf === '控除') totalDeduction += f.amount;
    else if (f.cf === '支出') {
      totalExpense += f.amount;
      const item = f.expense_item || '未分類';
      const tag = (f.sub_tag || '').trim() || '他';
      expenseSummary[item] = (expenseSummary[item] || 0) + f.amount;
      if (!expenseTagSummary[item]) expenseTagSummary[item] = {};
      expenseTagSummary[item][tag] = (expenseTagSummary[item][tag] || 0) + f.amount;
    }
  }

  const [budgets, otherBudgetItems] = await Promise.all([
    FinanceExBudget.find({ group: groupId, year: String(fiscalYear) }),
    fetchItemsByYear(groupId, fiscalYear)
  ]);
  const monthlyBudget = sumOtherFinanceBudgets(otherBudgetItems);
  const budgetMap = {};
  for (const b of budgets) {
    budgetMap[b.expense_item] = Number(b.budget) || 0;
    monthlyBudget.expense += Number(b.budget) || 0;
  }

  const expenseItems = Object.keys(budgetMap)
    .map(item => {
      const matched = budgets.find(b => b.expense_item === item);
      const order = matched?.display_order || 9999;
      const total = expenseSummary[item] || 0;
      const budget = budgetMap[item];
      return {
        item,
        total,
        budget,
        diff: budget - total,
        display_order: order
      };
    })
    .sort((a, b) => a.display_order - b.display_order);

  const cumulativeFinances = await Finance.find({
    group: groupId,
    date: { $gte: cumulativeMeta.start, $lte: cumulativeMeta.end }
  });

  const cumulativeActual = createFinanceSummaryActuals();
  const cumulativeSummary = {};
  const cumulativeTagSummary = {};
  for (const f of cumulativeFinances) {
    addFinanceSummaryActual(cumulativeActual, f);
    if (f.cf === '支出') {
      const item = f.expense_item || '未分類';
      const tag = (f.sub_tag || '').trim() || '他';
      cumulativeSummary[item] = (cumulativeSummary[item] || 0) + f.amount;
      if (!cumulativeTagSummary[item]) cumulativeTagSummary[item] = {};
      cumulativeTagSummary[item][tag] = (cumulativeTagSummary[item][tag] || 0) + f.amount;
    }
  }

  const cumulativeItems = Object.keys(budgetMap).map(item => {
    const total = cumulativeSummary[item] || 0;
    const monthlyBudgetValue = budgetMap[item];
    const budget = monthlyBudgetValue * cumulativeMeta.budgetMonthCount;
    return {
      item,
      total,
      budget,
      diff: budget - total
    };
  });
  const monthlySummaryRows = buildMonthlySummaryRows({
    monthlyActual,
    cumulativeActual,
    monthlyBudget,
    budgetMonthCount: cumulativeMeta.budgetMonthCount
  });
  const categoryGroups = await fetchExpenseCategoryGroups(groupId, fiscalYear);
  const expenseCategorySummaries = buildMonthlyExpenseCategorySummaries(categoryGroups, expenseItems, cumulativeItems);

  const ymValue = `${year}-${String(month).padStart(2, '0')}`;
  const summaryReflectionItems = monthlySummaryRows
    .filter(row => row.canReflect !== false && row.reflectionItem)
    .map(row => row.reflectionItem);
  const reflectionDocs = await FinanceMonthlyReflection.find({
    group: groupId,
    ym: ymValue,
    item: { $in: [...Object.keys(budgetMap), ...summaryReflectionItems] }
  })
    .populate('comments.user', 'displayname username')
    .lean();
  const monthlyReflections = {};
  reflectionDocs.forEach((reflection) => {
    monthlyReflections[reflection.item] = buildReflectionPayload(reflection, req.user);
  });

  let groupName = 'グループ';
  if (!req.session.groupName) {
    const group = await Group.findById(groupId);
    if (group) {
      groupName = group.group_name;
      req.session.groupName = group.group_name;
    }
  } else {
    groupName = req.session.groupName;
  }

  return {
    year,
    month,
    ymValue,
    totalIncome,
    totalDeduction,
    totalExpense,
    totalSaving,
    balance: totalIncome - totalDeduction - totalSaving - totalExpense,
    monthlySummaryRows,
    expenseItems,
    cumulativeItems,
    expenseTagSummary,
    cumulativeTagSummary,
    monthlyReflections,
    reflectionAction: '/export/dashboard/monthly-g/reflections',
    showTagSummary,
    showCategorySummary,
    expenseCategorySummaries,
    formAction: '/export/dashboard/monthly-g',
    excelAction: '/export/dashboard/monthly-g-exls',
    titlePrefix: `${groupName}`,
    viewType: 'group',
    fiscalStartMonth,
    cumulativeRangeLabel: cumulativeMeta.label,
    fiscalYear
  };
}

async function exportMonthlyDashboardWorkbook(data) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'All About me';
  workbook.created = new Date();
  const sheet = workbook.addWorksheet('Monthly Summary', {
    views: [{ state: 'frozen', ySplit: 14, showGridLines: false }]
  });

  const columnCount = 11;
  const darkFill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF44616D' } };
  const headerFill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9EAF7' }, bgColor: { argb: 'FFD9EAF7' } };
  const cumulativeFill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFF4F7' } };
  const totalFill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE6F4EA' } };
  const negativeFill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8D7DA' } };
  const subtleFill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF7FBFD' } };
  const commentFill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFF4F7' }, bgColor: { argb: 'FFEFF4F7' } };
  const whiteFont = { name: 'Meiryo UI', size: 12, bold: true, color: { argb: 'FFFFFFFF' } };
  const baseFont = { name: 'Meiryo UI', size: 11 };
  const smallFont = { name: 'Meiryo UI', size: 10 };
  const border = {
    top: { style: 'thin', color: { argb: 'FFB8C7CE' } },
    left: { style: 'thin', color: { argb: 'FFB8C7CE' } },
    bottom: { style: 'thin', color: { argb: 'FFB8C7CE' } },
    right: { style: 'thin', color: { argb: 'FFB8C7CE' } }
  };
  const thickBorder = {
    top: { style: 'medium', color: { argb: 'FF44616D' } },
    left: { style: 'medium', color: { argb: 'FF44616D' } },
    bottom: { style: 'medium', color: { argb: 'FF44616D' } },
    right: { style: 'medium', color: { argb: 'FF44616D' } }
  };
  const commentBorder = {
    top: { style: 'medium', color: { argb: 'FF000000' } },
    left: { style: 'medium', color: { argb: 'FF000000' } },
    bottom: { style: 'medium', color: { argb: 'FF000000' } },
    right: { style: 'medium', color: { argb: 'FF000000' } }
  };
  const commentDottedBorder = { style: 'dotted', color: { argb: 'FF000000' } };
  const titleFont = { name: 'Meiryo UI', size: 15, bold: true, color: { argb: 'FFFFFFFF' } };

  const applyCellStyle = (cell, options = {}) => {
    cell.font = options.font || baseFont;
    cell.alignment = options.alignment || { vertical: 'middle' };
    if (options.fill) cell.fill = options.fill;
    if (options.border !== false) cell.border = options.border || border;
    if (options.numFmt) cell.numFmt = options.numFmt;
  };
  const applyRange = (rowStart, rowEnd, colStart, colEnd, options = {}) => {
    for (let r = rowStart; r <= rowEnd; r++) {
      for (let c = colStart; c <= colEnd; c++) {
        applyCellStyle(sheet.getCell(r, c), options);
      }
    }
  };
  const forceMergedRowStyle = (rowNumber, colStart, colEnd, value, options = {}) => {
    const master = sheet.getCell(rowNumber, colStart);
    master.value = value;
    for (let col = colStart; col <= colEnd; col++) {
      const cell = sheet.getCell(rowNumber, col);
      cell.fill = options.fill;
      cell.font = options.font || baseFont;
      cell.alignment = options.alignment || { vertical: 'middle' };
      cell.border = options.border || border;
      cell.style = {
        ...cell.style,
        fill: options.fill,
        font: options.font || baseFont,
        alignment: options.alignment || { vertical: 'middle' },
        border: options.border || border
      };
    }
    master.value = value;
  };
  const forceRangeStyle = (rowStart, rowEnd, colStart, colEnd, options = {}) => {
    for (let row = rowStart; row <= rowEnd; row++) {
      for (let col = colStart; col <= colEnd; col++) {
        const cell = sheet.getCell(row, col);
        cell.fill = options.fill;
        cell.font = options.font || baseFont;
        cell.alignment = options.alignment || { vertical: 'middle' };
        cell.border = options.border || border;
        cell.style = {
          ...cell.style,
          fill: options.fill,
          font: options.font || baseFont,
          alignment: options.alignment || { vertical: 'middle' },
          border: options.border || border
        };
      }
    }
  };
  const setNumberCell = (row, col, value, options = {}) => {
    const cell = sheet.getCell(row, col);
    cell.value = value;
    applyCellStyle(cell, {
      ...options,
      alignment: options.alignment || { horizontal: 'right', vertical: 'middle' },
      numFmt: options.numFmt || '#,##0'
    });
    if (typeof value === 'number' && value < 0) {
      cell.fill = negativeFill;
      cell.font = { ...(cell.font || baseFont), bold: options.bold || cell.font?.bold, color: { argb: 'FF9C0006' } };
    }
    return cell;
  };
  const setTextCell = (row, col, value, options = {}) => {
    const cell = sheet.getCell(row, col);
    cell.value = value;
    applyCellStyle(cell, {
      ...options,
      alignment: options.alignment || { horizontal: 'left', vertical: 'middle' }
    });
    return cell;
  };
  const setSectionTitle = (row, colStart, colEnd, value) => {
    sheet.mergeCells(row, colStart, row, colEnd);
    const cell = sheet.getCell(row, colStart);
    cell.value = value;
    applyCellStyle(cell, {
      fill: darkFill,
      font: whiteFont,
      alignment: { horizontal: 'left', vertical: 'middle' },
      border: thickBorder
    });
    sheet.getRow(row).height = 20;
  };

  const cumulativeLabel = data.cumulativeRangeLabel || `${data.fiscalStartMonth || 1}月〜${data.month}月`;

  sheet.mergeCells(1, 2, 1, 11);
  applyRange(1, 1, 2, 11, {
    fill: darkFill,
    font: titleFont,
    alignment: { horizontal: 'center', vertical: 'middle' },
    border: false
  });
  sheet.getCell(1, 2).value = `${data.titlePrefix} 月間サマリー ${data.year}年${data.month}月`;
  sheet.getCell(1, 2).fill = darkFill;
  sheet.getCell(1, 2).font = titleFont;
  sheet.getCell(1, 2).alignment = { horizontal: 'center', vertical: 'middle' };
  sheet.getRow(1).height = 26;

  sheet.mergeCells(2, 2, 2, 11);
  sheet.getCell(2, 2).value = `累計: ${cumulativeLabel} / タグ別: ${data.showTagSummary ? 'あり' : 'なし'} / 上位カテゴリー別: ${data.showCategorySummary ? 'あり' : 'なし'}`;
  sheet.getCell(2, 2).font = { name: 'Meiryo UI', size: 10, color: { argb: 'FF4D5960' } };
  sheet.getCell(2, 2).alignment = { horizontal: 'right' };

  sheet.mergeCells(4, 2, 4, 5);
  sheet.mergeCells(4, 8, 4, 10);
  setTextCell(4, 2, '当月', { fill: darkFill, font: whiteFont, alignment: { horizontal: 'center', vertical: 'middle' }, border: thickBorder });
  setTextCell(4, 8, `累計（${cumulativeLabel}）`, { fill: darkFill, font: whiteFont, alignment: { horizontal: 'center', vertical: 'middle' }, border: thickBorder });
  applyRange(4, 4, 2, 5, { fill: darkFill, font: whiteFont, alignment: { horizontal: 'center', vertical: 'middle' }, border: thickBorder });
  applyRange(4, 4, 8, 10, { fill: darkFill, font: whiteFont, alignment: { horizontal: 'center', vertical: 'middle' }, border: thickBorder });

  ['実績', '予算', '予算差'].forEach((label, index) => {
    setTextCell(5, 3 + index, label, { fill: headerFill, font: { ...smallFont, bold: true }, alignment: { horizontal: 'right', vertical: 'middle' } });
    setTextCell(5, 8 + index, label, { fill: headerFill, font: { ...smallFont, bold: true }, alignment: { horizontal: 'right', vertical: 'middle' } });
  });
  setTextCell(5, 2, '', { fill: headerFill, font: smallFont });
  for (let r = 0; r < (data.monthlySummaryRows || []).length; r++) {
    const row = data.monthlySummaryRows[r];
    const excelRow = 6 + r;
    const isBalance = String(row.label || '').startsWith('収支');
    setTextCell(excelRow, 2, `${row.label}:`, { fill: subtleFill, font: { ...baseFont, bold: isBalance } });
    setNumberCell(excelRow, 3, row.actual, { fill: subtleFill, font: { ...baseFont, bold: isBalance } });
    setNumberCell(excelRow, 4, row.budget, { fill: subtleFill, font: { ...baseFont, bold: isBalance } });
    setNumberCell(excelRow, 5, row.diff, { fill: subtleFill, font: { ...baseFont, bold: isBalance } });
    setNumberCell(excelRow, 8, row.cumulative, { fill: cumulativeFill, font: { ...baseFont, bold: isBalance } });
    setNumberCell(excelRow, 9, row.cumulativeBudget, { fill: cumulativeFill, font: { ...baseFont, bold: isBalance } });
    setNumberCell(excelRow, 10, row.cumulativeDiff, { fill: cumulativeFill, font: { ...baseFont, bold: isBalance } });
  }

  setSectionTitle(12, 2, 11, `支出内訳（${data.month}月 & 累計）`);

  sheet.mergeCells(13, 2, 14, 2);
  sheet.mergeCells(13, 3, 14, 3);
  sheet.mergeCells(13, 4, 13, 6);
  sheet.mergeCells(13, 8, 13, 11);
  setTextCell(13, 2, '項目', { fill: headerFill, font: { ...baseFont, bold: true }, alignment: { horizontal: 'center', vertical: 'middle' } });
  setTextCell(13, 3, 'タグ', { fill: headerFill, font: { ...baseFont, bold: true }, alignment: { horizontal: 'center', vertical: 'middle' } });
  setTextCell(13, 4, `${data.month}月`, { fill: headerFill, font: { ...baseFont, bold: true }, alignment: { horizontal: 'center', vertical: 'middle' } });
  setTextCell(13, 8, cumulativeLabel, { fill: headerFill, font: { ...baseFont, bold: true }, alignment: { horizontal: 'center', vertical: 'middle' } });
  ['合計', '予算', '予算差'].forEach((label, index) => {
    setTextCell(14, 4 + index, label, { fill: headerFill, font: { ...smallFont, bold: true }, alignment: { horizontal: 'right', vertical: 'middle' } });
  });
  ['累計', '予算累計', '予算-累計', '累計（％）'].forEach((label, index) => {
    setTextCell(14, 8 + index, label, { fill: headerFill, font: { ...smallFont, bold: true }, alignment: { horizontal: 'right', vertical: 'middle' } });
  });
  applyRange(13, 14, 2, 6, { fill: headerFill, font: { ...baseFont, bold: true }, alignment: { horizontal: 'center', vertical: 'middle' } });
  applyRange(13, 14, 8, 11, { fill: headerFill, font: { ...baseFont, bold: true }, alignment: { horizontal: 'center', vertical: 'middle' } });

  const cumulativeMap = new Map((data.cumulativeItems || []).map(item => [item.item, item]));
  const combinedItems = (data.expenseItems || []).map(monthItem => ({
    item: monthItem.item,
    month: monthItem,
    cumulative: cumulativeMap.get(monthItem.item) || { total: 0, budget: 0, diff: 0 }
  }));
  const totals = combinedItems.reduce((acc, item) => {
    acc.monthTotal += item.month.total;
    acc.monthBudget += item.month.budget;
    acc.monthDiff += item.month.diff;
    acc.cumTotal += item.cumulative.total;
    acc.cumBudget += item.cumulative.budget;
    acc.cumDiff += item.cumulative.diff;
    return acc;
  }, { monthTotal: 0, monthBudget: 0, monthDiff: 0, cumTotal: 0, cumBudget: 0, cumDiff: 0 });

  const writeDetailRow = ({ rowNumber, item = '', tag = '', monthTotal = '', monthBudget = '', monthDiff = '', cumTotal = '', cumBudget = '', cumDiff = '', isTotal = false, isTag = false }) => {
    const fill = isTotal ? totalFill : subtleFill;
    const font = { ...baseFont, bold: isTotal, italic: isTag };
    setTextCell(rowNumber, 2, item, { fill, font });
    setTextCell(rowNumber, 3, tag, { fill, font });
    if (monthTotal !== '') setNumberCell(rowNumber, 4, monthTotal, { fill, font }); else setTextCell(rowNumber, 4, '', { fill, font });
    if (monthBudget !== '') setNumberCell(rowNumber, 5, monthBudget, { fill, font }); else setTextCell(rowNumber, 5, '', { fill, font });
    if (monthDiff !== '') setNumberCell(rowNumber, 6, monthDiff, { fill, font }); else setTextCell(rowNumber, 6, '', { fill, font });
    if (cumTotal !== '') setNumberCell(rowNumber, 8, cumTotal, { fill: isTotal ? totalFill : cumulativeFill, font }); else setTextCell(rowNumber, 8, '', { fill: isTotal ? totalFill : cumulativeFill, font });
    if (cumBudget !== '') setNumberCell(rowNumber, 9, cumBudget, { fill: isTotal ? totalFill : cumulativeFill, font }); else setTextCell(rowNumber, 9, '', { fill: isTotal ? totalFill : cumulativeFill, font });
    if (cumDiff !== '') setNumberCell(rowNumber, 10, cumDiff, { fill: isTotal ? totalFill : cumulativeFill, font }); else setTextCell(rowNumber, 10, '', { fill: isTotal ? totalFill : cumulativeFill, font });

    const rateCell = sheet.getCell(rowNumber, 11);
    const rateValue = typeof cumTotal === 'number' && typeof cumBudget === 'number'
      ? formatBudgetRatePercentValue(cumTotal, cumBudget)
      : null;
    rateCell.value = rateValue === null ? '-' : rateValue;
    applyCellStyle(rateCell, {
      fill: isTotal ? totalFill : { type: 'pattern', pattern: 'solid', fgColor: { argb: getBudgetRateToneArgb(rateValue) } },
      font,
      alignment: { horizontal: 'right', vertical: 'middle' },
      numFmt: rateValue === null ? undefined : '0.0%'
    });
  };

  let currentRow = 15;
  for (const itemData of combinedItems) {
    const { item, month, cumulative } = itemData;
    writeDetailRow({
      rowNumber: currentRow,
      item,
      monthTotal: month.total,
      monthBudget: month.budget,
      monthDiff: month.diff,
      cumTotal: cumulative.total,
      cumBudget: cumulative.budget,
      cumDiff: cumulative.diff
    });
    currentRow += 1;

    if (data.showTagSummary) {
      const rawTagSet = new Set([
        ...Object.keys(data.expenseTagSummary?.[item] || {}),
        ...Object.keys(data.cumulativeTagSummary?.[item] || {})
      ]);
      const hasNamedTag = Array.from(rawTagSet).some(tag => tag !== '他');
      const tagList = hasNamedTag ? Array.from(rawTagSet).sort((a, b) => {
        if (a === '他') return 1;
        if (b === '他') return -1;
        return a.localeCompare(b, 'ja');
      }) : [];
      for (const tag of tagList) {
        writeDetailRow({
          rowNumber: currentRow,
          isTag: true,
          tag,
          monthTotal: data.expenseTagSummary?.[item]?.[tag] || 0,
          cumTotal: data.cumulativeTagSummary?.[item]?.[tag] || 0
        });
        currentRow += 1;
      }
    }
  }

  writeDetailRow({
    rowNumber: currentRow,
    isTotal: true,
    item: '合計',
    monthTotal: totals.monthTotal,
    monthBudget: totals.monthBudget,
    monthDiff: totals.monthDiff,
    cumTotal: totals.cumTotal,
    cumBudget: totals.cumBudget,
    cumDiff: totals.cumDiff
  });
  currentRow += 1;

  if (data.showCategorySummary && (data.expenseCategorySummaries || []).length > 0) {
    currentRow += 1;
    setSectionTitle(currentRow, 2, 11, '上位カテゴリー別');
    currentRow += 1;
    for (const category of data.expenseCategorySummaries) {
      writeDetailRow({
        rowNumber: currentRow,
        item: category.name,
        monthTotal: category.month.total,
        monthBudget: category.month.budget,
        monthDiff: category.month.diff,
        cumTotal: category.cumulative.total,
        cumBudget: category.cumulative.budget,
        cumDiff: category.cumulative.diff
      });
      currentRow += 1;
    }
  }

  const reflectionEntries = [];
  const appendReflectionEntries = (reflectionKey, label) => {
    const reflection = data.monthlyReflections?.[reflectionKey];
    for (const comment of reflection?.comments || []) {
      if (!comment?.body) continue;
      reflectionEntries.push({
        label,
        authorName: comment.authorName || '未設定',
        createdAt: comment.createdAt || '',
        updatedAt: comment.updatedAt || '',
        body: comment.body
      });
    }
  };

  for (const row of data.monthlySummaryRows || []) {
    if (row.canReflect === false || !row.reflectionItem) continue;
    appendReflectionEntries(row.reflectionItem, row.label);
  }
  for (const itemData of combinedItems) {
    appendReflectionEntries(itemData.item, itemData.item);
  }
  const reflectionGroups = [];
  for (const entry of reflectionEntries) {
    const lastGroup = reflectionGroups[reflectionGroups.length - 1];
    if (lastGroup && lastGroup.label === entry.label) {
      lastGroup.comments.push(entry);
    } else {
      reflectionGroups.push({ label: entry.label, comments: [entry] });
    }
  }

  const commentMergedRows = [];
  const commentItemMergedRanges = [];
  if (reflectionGroups.length > 0) {
    currentRow += 2;

    applyRange(currentRow, currentRow, 2, 3, { fill: headerFill, font: { ...baseFont, bold: true }, alignment: { horizontal: 'center', vertical: 'middle' }, border: commentBorder });
    setTextCell(currentRow, 2, '項目', { fill: headerFill, font: { ...baseFont, bold: true }, alignment: { horizontal: 'center', vertical: 'middle' }, border: commentBorder });
    setTextCell(currentRow, 3, '記入者', { fill: headerFill, font: { ...baseFont, bold: true }, alignment: { horizontal: 'center', vertical: 'middle' }, border: commentBorder });
    sheet.mergeCells(currentRow, 4, currentRow, 11);
    forceMergedRowStyle(currentRow, 4, 11, 'コメント', {
      fill: headerFill,
      font: { ...baseFont, bold: true },
      alignment: { horizontal: 'center', vertical: 'middle' },
      border: commentBorder
    });
    commentMergedRows.push({
      rowNumber: currentRow,
      value: 'コメント',
      fill: headerFill,
      font: { ...baseFont, bold: true },
      alignment: { horizontal: 'center', vertical: 'middle' }
    });
    sheet.getRow(currentRow).height = 18;
    currentRow += 1;

    for (const group of reflectionGroups) {
      const groupStartRow = currentRow;
      const groupEndRow = currentRow + group.comments.length - 1;
      if (group.comments.length > 1) {
        sheet.mergeCells(groupStartRow, 2, groupEndRow, 2);
      }
      setTextCell(groupStartRow, 2, group.label, {
        fill: commentFill,
        font: baseFont,
        alignment: { horizontal: 'left', vertical: 'top', wrapText: true },
        border: commentBorder
      });
      commentItemMergedRanges.push({ rowStart: groupStartRow, rowEnd: groupEndRow, value: group.label });

      group.comments.forEach((entry, index) => {
        const isFirstComment = index === 0;
        const isLastComment = index === group.comments.length - 1;
        const rowBorder = {
          top: isFirstComment ? commentBorder.top : commentDottedBorder,
          left: commentBorder.left,
          bottom: isLastComment ? commentBorder.bottom : commentDottedBorder,
          right: commentBorder.right
        };
        const authorText = entry.updatedAt
          ? `${entry.authorName}\n${entry.createdAt}\n更新: ${entry.updatedAt}`
          : `${entry.authorName}\n${entry.createdAt}`;

        setTextCell(currentRow, 3, authorText, { fill: commentFill, font: smallFont, alignment: { horizontal: 'left', vertical: 'top', wrapText: true }, border: rowBorder });
        sheet.mergeCells(currentRow, 4, currentRow, 11);
        forceMergedRowStyle(currentRow, 4, 11, entry.body, {
          fill: commentFill,
          font: baseFont,
          alignment: { horizontal: 'left', vertical: 'top', wrapText: true },
          border: rowBorder
        });
        commentMergedRows.push({
          rowNumber: currentRow,
          value: entry.body,
          fill: commentFill,
          font: baseFont,
          alignment: { horizontal: 'left', vertical: 'top', wrapText: true },
          border: rowBorder
        });
        const bodyLineCount = String(entry.body || '')
          .split(/\r?\n/)
          .reduce((count, line) => count + Math.max(1, Math.ceil(line.length / 80)), 0);
        sheet.getRow(currentRow).height = Math.max(42, Math.min(140, 18 + bodyLineCount * 16));
        currentRow += 1;
      });
    }
  }

  const widths = [3, 28, 14, 13, 12, 13, 3, 13, 13, 13, 12];
  widths.forEach((width, index) => {
    sheet.getColumn(index + 1).width = width;
  });
  sheet.getColumn(7).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFFFF' } };

  sheet.eachRow((row) => {
    row.eachCell({ includeEmpty: true }, (cell, col) => {
      if (col > columnCount) return;
      cell.font = cell.font || baseFont;
      cell.alignment = cell.alignment || { vertical: 'middle' };
    });
  });
  sheet.getColumn(1).eachCell({ includeEmpty: true }, cell => {
    cell.border = {};
  });
  sheet.getColumn(7).eachCell({ includeEmpty: true }, cell => {
    cell.border = {};
  });
  for (const range of commentItemMergedRanges) {
    forceRangeStyle(range.rowStart, range.rowEnd, 2, 2, {
      fill: commentFill,
      font: baseFont,
      alignment: { horizontal: 'left', vertical: 'top', wrapText: true },
      border: commentBorder
    });
    sheet.getCell(range.rowStart, 2).value = range.value;
  }
  for (const row of commentMergedRows) {
    forceMergedRowStyle(row.rowNumber, 4, 11, row.value, {
      fill: row.fill,
      font: row.font,
      alignment: row.alignment,
      border: row.border || commentBorder
    });
  }
  applyRange(1, 1, 2, 11, {
    fill: darkFill,
    font: titleFont,
    alignment: { horizontal: 'center', vertical: 'middle' },
    border: false
  });
  sheet.getCell(1, 2).value = `${data.titlePrefix} 月間サマリー ${data.year}年${data.month}月`;
  sheet.getRow(1).height = 26;

  sheet.pageSetup = {
    orientation: 'landscape',
    paperSize: 9,
    fitToPage: true,
    fitToWidth: 1,
    fitToHeight: 1,
    horizontalCentered: true,
    margins: { left: 0.25, right: 0.25, top: 0.3, bottom: 0.3, header: 0, footer: 0 }
  };

  return workbook;
}

//formのリクエストが来たときにパースしてreq.bodyに入れてくれる
router.use(express.urlencoded({ extended: true }));
router.use(methodOverride('_method'));

//export画面の表示
router.get('/view', isLoggedIn, catchAsync(async (req, res) => {
    const activeGroupId = req.session.activeGroupId;
    if (!activeGroupId) {
        req.flash('error', 'アクティブなグループが選択されていません');
        return res.redirect('/group_list');
    }

    const allUsers = await FinanceUser.find({ groups: activeGroupId });

    res.render('export', {
        page: 'export',
        allUsers,
        activeGroupId
    });
}));

//件数カウント用のルート
router.get('/count', isLoggedIn, catchAsync(async (req, res) => {
    const activeGroupId = req.session.activeGroupId;
    if (!activeGroupId) {
        return res.status(400).json({ error: 'アクティブなグループが選択されていません' });
    }

    const { year, from, to, user } = req.query;

    const filter = { group: activeGroupId };

    if (year) {
        const start = new Date(`${year}-01-01`);
        const end = new Date(`${parseInt(year) + 1}-01-01`);
        filter.date = { $gte: start, $lt: end };
    } else if (from || to) {
        filter.date = {};
        if (from) filter.date.$gte = new Date(from);
        if (to) filter.date.$lte = new Date(to);
    }

    if (user) {
        if (mongoose.Types.ObjectId.isValid(user)) {
            filter.user = new mongoose.Types.ObjectId(user);
        } else {
            return res.status(400).json({ error: '無効なユーザーIDです' });
        }
    }

    const count = await Finance.countDocuments(filter);

    // キャッシュを無効化
    res.set('Cache-Control', 'no-store');

    res.json({ count });
}));

// エクスポート用のエンドポイント
router.get('/', isLoggedIn, catchAsync(async (req, res) => {
    const activeGroupId = req.session.activeGroupId;
    if (!activeGroupId) {
      req.flash('error', 'アクティブなグループが選択されていません');
      return res.redirect('/group_list');
    }
  
    const { year, from, to, user } = req.query;
    const filter = { group: activeGroupId };

    if (year) {
      const start = new Date(`${year}-01-01`);
      const end = new Date(`${parseInt(year) + 1}-01-01`);
      filter.date = { $gte: start, $lt: end };
    } else if (from || to) {
      filter.date = {};
      if (from) {
        const startDate = new Date(from);
        startDate.setHours(0, 0, 0, 0);
        filter.date.$gte = startDate;
    }
    if (to) {
        const endDate = new Date(to);
        endDate.setHours(23, 59, 59, 999);
        filter.date.$lte = endDate;
    }
    }
  
    if (user) {
      filter.user = user;
    }

    const finances = await Finance.find(filter)
      .populate('user')
      .sort({ date: 1 });

    const columns = [
      { header: '日付', key: 'date' },
      { header: '月', key: 'month' },
      { header: '日', key: 'day' },
      { header: '区分', key: 'cf' },
      { header: '収入項目', key: 'income_item' },
      { header: '支出項目', key: 'expense_item' },
      { header: '控除項目', key: 'dedu_item' },
      { header: '貯蓄項目', key: 'saving_item' },
      { header: '内容', key: 'content' },
      { header: '金額', key: 'amount' },
      { header: '支払種別', key: 'payment_type' },
      { header: '使用者', key: 'user' },
      { header: 'no', key: 'id' }
    ];

    const rows = finances.map(item => ({
      date: item.date,
      month: item.month,
      day: item.day,
      cf: item.cf,
      income_item: item.income_item,
      expense_item: item.expense_item,
      dedu_item: item.dedu_item,
      saving_item: item.saving_item,
      content: item.content,
      amount: item.amount,
      payment_type: item.payment_type,
      user: item.user?.displayname || '',
      id: item._id.toString()
    }));

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Finance Data', {
      views: [{ state: 'frozen', ySplit: 1 }]
    });
    sheet.columns = columns;
    sheet.addRows(rows);
    sheet.getColumn(1).numFmt = 'yyyy-mm-dd';

    const headerRow = sheet.getRow(1);
    headerRow.eachCell((cell) => {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: '006400' } };
      cell.font = { color: { argb: 'FFFFFFFF' }, bold: true };
    });

    const lastCol = (() => {
      let n = columns.length;
      let s = '';
      while (n > 0) {
        const m = (n - 1) % 26;
        s = String.fromCharCode(65 + m) + s;
        n = Math.floor((n - 1) / 26);
      }
      return s;
    })();
    sheet.autoFilter = { from: 'A1', to: `${lastCol}1` };

    sheet.columns.forEach((col) => {
      let maxLen = String(col.header || '').length;
      col.eachCell({ includeEmpty: true }, (cell, rowNumber) => {
        if (rowNumber === 1) return;
        let text = cell.value;
        if (text == null) return;
        if (text instanceof Date) text = text.toISOString().slice(0, 10);
        if (typeof text === 'object' && text.text) text = text.text;
        maxLen = Math.max(maxLen, String(text).length);
      });
      col.width = Math.min(Math.max(maxLen + 2, 10), 60);
    });

    // ファイル名と保存場所の指定
    const now = new Date();
    const formattedDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const formattedTime = `${String(now.getHours()).padStart(2, '0')}-${String(now.getMinutes()).padStart(2, '0')}-${String(now.getSeconds()).padStart(2, '0')}`;
    // const homedir = require('os').homedir();
    // const outputPath = path.join(homedir, 'Downloads', `exported_data_${formattedDate}_${formattedTime}.xlsx`);
    const outputDir = process.env.NODE_ENV === 'production' ? '/tmp' : path.join(require('os').homedir(), 'Downloads');
    const outputPath = path.join(outputDir, `exported_data_${formattedDate}_${formattedTime}.xlsx`);

    // Excelファイルとして保存
    await workbook.xlsx.writeFile(outputPath);

    // エクスポート完了後にダウンロードリンクを送信
    res.download(outputPath, `exported_data_${formattedDate}_${formattedTime}.xlsx`, (err) => {
        if (err) {
            console.error('エラー:', err);
            res.status(500).send('エクスポートに失敗しました');
        }
    });
    await logAction({ req, action: 'EXCELファイルの出力', target: '家計簿' });  
    req.flash('success', 'ファイルのエクスポートに成功しました');
}));

// 月別のDashboard表示のルート（個人）
router.get('/dashboard/monthly-m', isLoggedIn, async (req, res) => {
  let year, month;
  if (req.query.ym) {
    const [y, m] = req.query.ym.split('-');
    year = parseInt(y);
    month = parseInt(m);
  } else {
    year = new Date().getFullYear();
    month = new Date().getMonth() + 1;
  }

  const start = new Date(year, month - 1, 1);
  const end = new Date(year, month, 1);

  const userId = req.user._id;
  const groupId = req.session.activeGroupId;
  const showTagSummary = resolveDashboardTagSummary(req, 'monthly-m');
  const showCategorySummary = resolveDashboardCategorySummary(req, 'monthly-m');
  const fiscalStartMonth = await getGroupFiscalStartMonth(groupId);
  const cumulativeMeta = getMonthlyCumulativeMeta(year, month, fiscalStartMonth);
  const fiscalYear = cumulativeMeta.fiscalYear;

  const finances = await Finance.find({
    user: userId,
    group: groupId,
    date: { $gte: start, $lt: end }
  });

  let totalIncome = 0, totalDeduction = 0, totalSaving = 0, totalExpense = 0;
  const monthlyActual = createFinanceSummaryActuals();
  let expenseSummary = {};
  let expenseTagSummary = {};

  for (let f of finances) {
    addFinanceSummaryActual(monthlyActual, f);
    if (f.cf === '収入') totalIncome += f.amount;
    else if (f.cf === '貯蓄') totalSaving += f.amount;
    else if (f.cf === '控除') totalDeduction += f.amount;
    else if (f.cf === '支出') {
      totalExpense += f.amount;
      const item = f.expense_item || '未分類';
      const tag = (f.sub_tag || '').trim() || '他';
      expenseSummary[item] = (expenseSummary[item] || 0) + f.amount;
      if (!expenseTagSummary[item]) expenseTagSummary[item] = {};
      expenseTagSummary[item][tag] = (expenseTagSummary[item][tag] || 0) + f.amount;
    }
  }

  const [budgets, otherBudgetItems] = await Promise.all([
    FinanceExBudgetPersonal.find({
      group: groupId,
      user: userId,
      year: String(fiscalYear)
    }),
    PersonalItem.find({
      group: groupId,
      user: userId,
      year: String(fiscalYear)
    })
  ]);
  const monthlyBudget = sumOtherFinanceBudgets(otherBudgetItems);
  const budgetMap = {};
  for (let b of budgets) {
    budgetMap[b.expense_item] = Number(b.budget) || 0;
    monthlyBudget.expense += Number(b.budget) || 0;
  }

  const expenseItems = Object.keys(budgetMap)
    .map(item => {
      const matched = budgets.find(b => b.expense_item === item);
      const order = matched?.display_order || 9999;
      const total = expenseSummary[item] || 0;
      const budget = budgetMap[item];
      return {
        item,
        total,
        budget,
        diff: budget - total,
        display_order: order
      };
    })
    .sort((a, b) => a.display_order - b.display_order);

  // === 累計集計: 年度開始月から表示中の月まで ===
  const startOfYear = cumulativeMeta.start;
  const endOfCurrentMonth = cumulativeMeta.end;

  const cumulativeFinances = await Finance.find({
    user: userId,
    group: groupId,
    date: { $gte: startOfYear, $lte: endOfCurrentMonth }
  });

  const cumulativeActual = createFinanceSummaryActuals();
  let cumulativeSummary = {};
  let cumulativeTagSummary = {};
  for (let f of cumulativeFinances) {
    addFinanceSummaryActual(cumulativeActual, f);
    if (f.cf === '支出') {
      const item = f.expense_item || '未分類';
      const tag = (f.sub_tag || '').trim() || '他';
      cumulativeSummary[item] = (cumulativeSummary[item] || 0) + f.amount;
      if (!cumulativeTagSummary[item]) cumulativeTagSummary[item] = {};
      cumulativeTagSummary[item][tag] = (cumulativeTagSummary[item][tag] || 0) + f.amount;
    }
  }

  const cumulativeItems = Object.keys(budgetMap).map(item => {
    const total = cumulativeSummary[item] || 0;
    const monthlyBudget = budgetMap[item];
    const budget = monthlyBudget * cumulativeMeta.budgetMonthCount;
    return {
      item,
      total,
      budget,
      diff: budget - total
    };
  });
  const monthlySummaryRows = buildMonthlySummaryRows({
    monthlyActual,
    cumulativeActual,
    monthlyBudget,
    budgetMonthCount: cumulativeMeta.budgetMonthCount
  });
  const categoryGroups = await fetchExpenseCategoryGroups(groupId, fiscalYear);
  const expenseCategorySummaries = buildMonthlyExpenseCategorySummaries(categoryGroups, expenseItems, cumulativeItems);

  res.render('dashboard/monthly', {
    year, month,
    totalIncome,
    totalDeduction,
    totalExpense,
    totalSaving,
    balance: totalIncome - totalDeduction - totalSaving - totalExpense,
    monthlySummaryRows,
    expenseItems,
    cumulativeItems,
    expenseTagSummary,
    cumulativeTagSummary,
    showTagSummary,
    showCategorySummary,
    expenseCategorySummaries,
    formAction: '/export/dashboard/monthly-m',
    titlePrefix: `${req.user.displayname}さん`,
    viewType: 'user',
    fiscalStartMonth,
    cumulativeRangeLabel: cumulativeMeta.label,
    fiscalYear,
    mainClass: 'container dashboard-monthly-main'
  });
});

// 月次カレンダー集計（個人） 繰越現金保存
router.post('/dashboard/monthly-calendar-m/carry-cash', isLoggedIn, async (req, res) => {
  try {
    const groupId = req.session.activeGroupId;
    if (!groupId) {
      req.flash('error', 'アクティブなグループが選択されていません');
      return res.redirect('/group_list');
    }

    const { year, month } = parseYearMonth(req.body.ym, new Date());
    const ymValue = `${year}-${String(month).padStart(2, '0')}`;
    const activeGroup = await Group.findById(groupId).select('financeWalletManagementEnabled').lean();
    const walletManagementEnabled = activeGroup?.financeWalletManagementEnabled === true;
    if (!walletManagementEnabled) {
      req.flash('error', 'お財布管理が「しない」のため、繰越現金は保存できません');
      return res.redirect(`/export/dashboard/monthly-calendar-m?ym=${ymValue}`);
    }

    const rawCarryCash = Number(req.body.carryCash);
    const carryCash = Number.isFinite(rawCarryCash) ? rawCarryCash : 0;

    await FinanceMonthlyCalendar.findOneAndUpdate(
      { group: groupId, year, month },
      {
        $set: {
          ym: ymValue,
          carryCash,
          updatedBy: req.user._id
        }
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    req.flash('success', '繰越現金を保存しました');
    return res.redirect(`/export/dashboard/monthly-calendar-m?ym=${ymValue}`);
  } catch (err) {
    console.error('❌ 繰越現金保存エラー:', err);
    req.flash('error', '繰越現金の保存に失敗しました');
    return res.redirect('/export/dashboard/monthly-calendar-m');
  }
});

// 月次カレンダー 予定メモ登録・更新
router.post('/dashboard/monthly-calendar-m/memo', isLoggedIn, async (req, res) => {
  try {
    const groupId = req.session.activeGroupId;
    if (!groupId) {
      return res.status(400).json({ ok: false, message: 'アクティブなグループが選択されていません' });
    }

    const { year, month } = parseYearMonth(req.body.ym, new Date());
    const day = normalizeCalendarDay(req.body.day);
    if (!day) {
      return res.status(400).json({ ok: false, message: '日付が不正です' });
    }
    const daysInMonth = new Date(year, month, 0).getDate();
    if (day > daysInMonth) {
      return res.status(400).json({ ok: false, message: 'この月に存在しない日付です' });
    }

    const ymValue = `${year}-${String(month).padStart(2, '0')}`;
    const note = String(req.body.note || '').trim();
    const rawCashTopup = Number(req.body.cashTopup);
    const activeGroup = await Group.findById(groupId).select('financeWalletManagementEnabled').lean();
    const walletManagementEnabled = activeGroup?.financeWalletManagementEnabled === true;
    const cashTopup = walletManagementEnabled && Number.isFinite(rawCashTopup)
      ? Math.max(rawCashTopup, 0)
      : 0;

    const doc = await FinanceMonthlyCalendar.findOneAndUpdate(
      { group: groupId, year, month },
      {
        $setOnInsert: { ym: ymValue, plannedMemos: [] }
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    const plannedMemos = Array.isArray(doc.plannedMemos)
      ? doc.plannedMemos.map((m) => ({
          day: Number(m.day),
          note: String(m.note || '').trim(),
          cashTopup: Number(m.cashTopup) || 0
        }))
      : [];

    const nextEntry = { day, note, cashTopup };
    const targetIndex = plannedMemos.findIndex((m) => m.day === day);
    if (!note && cashTopup === 0) {
      if (targetIndex >= 0) {
        plannedMemos.splice(targetIndex, 1);
      }
    } else {
      if (targetIndex >= 0) {
        plannedMemos[targetIndex] = nextEntry;
      } else {
        plannedMemos.push(nextEntry);
      }
    }

    plannedMemos.sort((a, b) => a.day - b.day);
    doc.ym = ymValue;
    doc.plannedMemos = plannedMemos;
    doc.updatedBy = req.user._id;
    await doc.save();

    return res.json({ ok: true, entry: nextEntry });
  } catch (err) {
    console.error('❌ カレンダーメモ保存エラー:', err);
    return res.status(500).json({ ok: false, message: '保存に失敗しました' });
  }
});

// 月次カレンダー 予定メモ削除
router.post('/dashboard/monthly-calendar-m/memo/delete', isLoggedIn, async (req, res) => {
  try {
    const groupId = req.session.activeGroupId;
    if (!groupId) {
      return res.status(400).json({ ok: false, message: 'アクティブなグループが選択されていません' });
    }

    const { year, month } = parseYearMonth(req.body.ym, new Date());
    const day = normalizeCalendarDay(req.body.day);
    if (!day) {
      return res.status(400).json({ ok: false, message: '日付が不正です' });
    }
    const daysInMonth = new Date(year, month, 0).getDate();
    if (day > daysInMonth) {
      return res.status(400).json({ ok: false, message: 'この月に存在しない日付です' });
    }

    const doc = await FinanceMonthlyCalendar.findOne({ group: groupId, year, month });
    if (!doc) {
      return res.json({ ok: true });
    }

    const before = Array.isArray(doc.plannedMemos) ? doc.plannedMemos.length : 0;
    doc.plannedMemos = (doc.plannedMemos || []).filter((m) => Number(m.day) !== day);
    const after = doc.plannedMemos.length;
    if (before !== after) {
      doc.updatedBy = req.user._id;
      await doc.save();
    }

    return res.json({ ok: true });
  } catch (err) {
    console.error('❌ カレンダーメモ削除エラー:', err);
    return res.status(500).json({ ok: false, message: '削除に失敗しました' });
  }
});

// 月次カレンダー集計（個人）
router.get('/dashboard/monthly-calendar-m', isLoggedIn, async (req, res) => {
  try {
    const groupId = req.session.activeGroupId;
    if (!groupId) {
      req.flash('error', 'アクティブなグループが選択されていません');
      return res.redirect('/group_list');
    }

    const calendarData = await buildMonthlyCalendarData({ groupId, ymRaw: req.query.ym });
    const todayJst = new Intl.DateTimeFormat('ja-JP', {
      timeZone: 'Asia/Tokyo',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric'
    }).format(new Date());

    const todayJstParts = getJstTodayParts();
    const todayDay = (calendarData.year === todayJstParts.year && calendarData.month === todayJstParts.month)
      ? todayJstParts.day
      : null;

    res.render('dashboard/monthlyCalendar', {
      ...calendarData,
      formAction: '/export/dashboard/monthly-calendar-m',
      excelAction: '/export/dashboard/monthly-calendar-m-exls',
      carryCashAction: '/export/dashboard/monthly-calendar-m/carry-cash',
      memoSaveAction: '/export/dashboard/monthly-calendar-m/memo',
      memoDeleteAction: '/export/dashboard/monthly-calendar-m/memo/delete',
      todayDay,
      todayJst,
      mainClass: 'container-fluid dashboard-calendar-main'
    });
  } catch (err) {
    console.error('❌ 月次カレンダー集計ルートエラー:', err);
    res.status(500).send('月次カレンダー集計エラー');
  }
});

// 月次カレンダー集計（個人）Excel出力
router.get('/dashboard/monthly-calendar-m-exls', isLoggedIn, async (req, res) => {
  try {
    const groupId = req.session.activeGroupId;
    if (!groupId) {
      req.flash('error', 'アクティブなグループが選択されていません');
      return res.redirect('/group_list');
    }

    const calendarData = await buildMonthlyCalendarData({ groupId, ymRaw: req.query.ym });
    const todayJst = new Intl.DateTimeFormat('ja-JP', {
      timeZone: 'Asia/Tokyo',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric'
    }).format(new Date());
    const workbook = await exportMonthlyCalendarWorkbook(calendarData, todayJst);
    const fileName = `${calendarData.ymValue}_月次カレンダー集計.xlsx`;

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`);
    await workbook.xlsx.write(res);
    res.end();
  } catch (err) {
    console.error('❌ 月次カレンダーExcel出力エラー:', err);
    res.status(500).send('月次カレンダーExcel出力エラー');
  }
});

//月別のDashboard表示のルート（グループ）
router.get('/dashboard/monthly-g', isLoggedIn, async (req, res) => {
  try {
    const dashboardData = await buildMonthlyGroupDashboardData(req);
    res.render('dashboard/monthly', { ...dashboardData, mainClass: 'container dashboard-monthly-main' });
  } catch (err) {
    console.error('❌ 月次集計ルートエラー:', err);
    res.status(500).send('月次集計エラー');
  }
});

//月別のDashboardをEXCELで出力（グループ）
router.get('/dashboard/monthly-g-exls', isLoggedIn, async (req, res) => {
  try {
    const dashboardData = await buildMonthlyGroupDashboardData(req);
    const workbook = await exportMonthlyDashboardWorkbook(dashboardData);
    const fileName = `${dashboardData.year}-${String(dashboardData.month).padStart(2, '0')}_月次集計_${dashboardData.titlePrefix}.xlsx`;

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`);
    await workbook.xlsx.write(res);
    res.end();
  } catch (err) {
    console.error('❌ 月次集計Excel出力エラー:', err);
    res.status(500).send('月次集計Excel出力エラー');
  }
});

// 月次振返りコメント追加（グループ）
router.post('/dashboard/monthly-g/reflections', isLoggedIn, async (req, res) => {
  try {
    const groupId = req.session.activeGroupId;
    if (!groupId) {
      return res.status(400).json({ ok: false, message: 'アクティブなグループが選択されていません' });
    }

    const { year, month } = parseYearMonth(req.body.ym, new Date());
    const ymValue = `${year}-${String(month).padStart(2, '0')}`;
    const item = String(req.body.item || '').trim();
    const body = String(req.body.body || '').trim();
    if (!item) {
      return res.status(400).json({ ok: false, message: '項目が未指定です' });
    }
    if (!body) {
      return res.status(400).json({ ok: false, message: 'コメントを入力してください' });
    }

    const fiscalStartMonth = await getGroupFiscalStartMonth(groupId);
    const fiscalYear = getFiscalYearForDate(new Date(year, month - 1, 1), fiscalStartMonth) ?? year;
    const now = new Date();
    const reflection = await FinanceMonthlyReflection.findOneAndUpdate(
      { group: groupId, ym: ymValue, item },
      {
        $setOnInsert: { group: groupId, fiscalYear, year, month, ym: ymValue, item },
        $push: {
          comments: {
            user: req.user._id,
            body,
            createdAt: now
          }
        }
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    )
      .populate('comments.user', 'displayname username');

    return res.json({ ok: true, reflection: buildReflectionPayload(reflection, req.user) });
  } catch (err) {
    console.error('❌ 月次振返りコメント追加エラー:', err);
    return res.status(500).json({ ok: false, message: 'コメントの保存に失敗しました' });
  }
});

// 月次振返りコメント更新（グループ）
router.put('/dashboard/monthly-g/reflections/:reflectionId/comments/:commentId', isLoggedIn, async (req, res) => {
  try {
    const groupId = req.session.activeGroupId;
    const { reflectionId, commentId } = req.params;
    const body = String(req.body.body || '').trim();
    if (!groupId) {
      return res.status(400).json({ ok: false, message: 'アクティブなグループが選択されていません' });
    }
    if (!mongoose.Types.ObjectId.isValid(reflectionId) || !mongoose.Types.ObjectId.isValid(commentId)) {
      return res.status(400).json({ ok: false, message: '対象コメントが不正です' });
    }
    if (!body) {
      return res.status(400).json({ ok: false, message: 'コメントを入力してください' });
    }

    const reflection = await FinanceMonthlyReflection.findOne({ _id: reflectionId, group: groupId });
    const comment = reflection?.comments?.id(commentId);
    if (!reflection || !comment) {
      return res.status(404).json({ ok: false, message: 'コメントが見つかりません' });
    }
    const canEdit = req.user?.isAdmin === true || comment.user?.toString() === req.user._id.toString();
    if (!canEdit) {
      return res.status(403).json({ ok: false, message: 'このコメントは編集できません' });
    }

    comment.body = body;
    comment.updatedAt = new Date();
    await reflection.save();
    await reflection.populate('comments.user', 'displayname username');

    return res.json({ ok: true, reflection: buildReflectionPayload(reflection, req.user) });
  } catch (err) {
    console.error('❌ 月次振返りコメント更新エラー:', err);
    return res.status(500).json({ ok: false, message: 'コメントの更新に失敗しました' });
  }
});

// 月次振返りコメント削除（グループ）
router.delete('/dashboard/monthly-g/reflections/:reflectionId/comments/:commentId', isLoggedIn, async (req, res) => {
  try {
    const groupId = req.session.activeGroupId;
    const { reflectionId, commentId } = req.params;
    if (!groupId) {
      return res.status(400).json({ ok: false, message: 'アクティブなグループが選択されていません' });
    }
    if (!mongoose.Types.ObjectId.isValid(reflectionId) || !mongoose.Types.ObjectId.isValid(commentId)) {
      return res.status(400).json({ ok: false, message: '対象コメントが不正です' });
    }

    const reflection = await FinanceMonthlyReflection.findOne({ _id: reflectionId, group: groupId });
    const comment = reflection?.comments?.id(commentId);
    if (!reflection || !comment) {
      return res.status(404).json({ ok: false, message: 'コメントが見つかりません' });
    }
    const canDelete = req.user?.isAdmin === true || comment.user?.toString() === req.user._id.toString();
    if (!canDelete) {
      return res.status(403).json({ ok: false, message: 'このコメントは削除できません' });
    }

    comment.deleteOne();
    if (reflection.comments.length === 0) {
      await FinanceMonthlyReflection.deleteOne({ _id: reflection._id });
      return res.json({ ok: true, reflection: null, item: reflection.item });
    }

    await reflection.save();
    await reflection.populate('comments.user', 'displayname username');
    return res.json({ ok: true, reflection: buildReflectionPayload(reflection, req.user) });
  } catch (err) {
    console.error('❌ 月次振返りコメント削除エラー:', err);
    return res.status(500).json({ ok: false, message: 'コメントの削除に失敗しました' });
  }
});

//年間収支実績（個人）
router.get('/dashboard/yearly-m', async (req, res) => {
  try {
    const groupId = req.session.activeGroupId;
    const userId = req.user._id;
    const fiscalStartMonth = await getGroupFiscalStartMonth(groupId);
    const period = resolveYearlySummaryPeriod(req.query.year, req.query.month, fiscalStartMonth);
    const { year, selectedMonth, defaultYear, fiscalRange, fiscalMonths, monthOptions, budgetMonthCount } = period;
    const showTagSummary = resolveDashboardTagSummary(req, 'yearly-m');
    const showCategorySummary = resolveDashboardCategorySummary(req, 'yearly-m');
    const monthIndexMap = new Map(fiscalMonths.map((m, idx) => [m, idx + 1]));

    const result = await Finance.aggregate([
      {
        $match: {
          group: new mongoose.Types.ObjectId(groupId),
          user: new mongoose.Types.ObjectId(userId),
          date: {
            $gte: fiscalRange.start,
            $lt: fiscalRange.end
          }
        }
      },
      {
        $project: {
          month: { $month: { date: '$date', timezone: 'Asia/Tokyo' } },
          cf: 1,
          amount: 1,
          expense_item: 1,
          sub_tag: 1
        }
      },
      {
        $group: {
          _id: {
            month: '$month',
            cf: '$cf',
            expense_item: '$expense_item',
            sub_tag: '$sub_tag'
          },
          total: { $sum: '$amount' }
        }
      },
      {
        $sort: { '_id.month': 1 }
      }
    ]);

    const monthlySummary = {};
    const monthlyExpensesDetail = {};
    const monthlyExpenseTagDetail = {};

    for (let m = 1; m <= 12; m++) {
      monthlySummary[m] = { 支出: 0, 控除: 0, 収入: 0, 貯蓄: 0 };
      monthlyExpensesDetail[m] = {};
      monthlyExpenseTagDetail[m] = {};
    }

    result.forEach(r => {
      const { month, cf, expense_item, sub_tag } = r._id;
      const fiscalMonth = monthIndexMap.get(month);
      if (!fiscalMonth) return;
      const total = r.total;
      if (!monthlySummary[fiscalMonth][cf]) monthlySummary[fiscalMonth][cf] = 0;
      monthlySummary[fiscalMonth][cf] += total;

      if (cf === '支出' && expense_item) {
        if (!monthlyExpensesDetail[fiscalMonth][expense_item]) {
          monthlyExpensesDetail[fiscalMonth][expense_item] = 0;
        }
        monthlyExpensesDetail[fiscalMonth][expense_item] += total;
        const tag = (sub_tag || '').trim() || '他';
        if (!monthlyExpenseTagDetail[fiscalMonth][expense_item]) {
          monthlyExpenseTagDetail[fiscalMonth][expense_item] = {};
        }
        monthlyExpenseTagDetail[fiscalMonth][expense_item][tag] =
          (monthlyExpenseTagDetail[fiscalMonth][expense_item][tag] || 0) + total;
      }
    });
    // Dynamically build ex_cfs from budget items
    const budgets = await FinanceExBudget.find({ group: groupId, year: String(year) });
    const budgetMap = {};
    const ex_cfs = [];
    for (let b of budgets) {
      budgetMap[b.expense_item] = b.budget || 0;
      if (b.expense_item && !ex_cfs.includes(b.expense_item)) {
        ex_cfs.push(b.expense_item);
      }
    }

    // === 累計予算計算: 現在月までの累計予算を計算 ===
    const cumulativeBudgetMap = {};
    for (let [item, monthlyBudget] of Object.entries(budgetMap)) {
      cumulativeBudgetMap[item] = monthlyBudget * budgetMonthCount;
    }

    // 追加: Itemsモデルからgroup一致のデータを取得し、各カテゴリ合計を算出
    const totalBudgets = {
      収入: 0,
      貯蓄: 0,
      控除: 0,
      支出: 0
    };
    // la_cfを正規化するマップ
    const cfMap = {
      '収入項目': '収入',
      '貯蓄項目': '貯蓄',
      '控除項目': '控除',
      '支出項目': '支出'
    };
    const items = await fetchItemsByYear(groupId, year);
    for (const i of items) {
      const cfKey = cfMap[i.la_cf];
      if (cfKey && cfKey !== '支出' && totalBudgets[cfKey] !== undefined) {
        totalBudgets[cfKey] += i.budget;
      }
    }
    const exBudgets = await FinanceExBudget.find({ group: groupId, year: String(year) });
    for (const ex of exBudgets) {
      totalBudgets['支出'] += ex.budget || 0;
    }

    const firstYear = 2022;
    const lastYear = defaultYear;
    const availableYears = Array.from({ length: Math.max(lastYear - firstYear + 1, 1) }, (_, i) => firstYear + i);
    if (!availableYears.includes(year)) {
      availableYears.push(year);
      availableYears.sort((a, b) => a - b);
    }

    const categoryGroups = await fetchExpenseCategoryGroups(groupId, year);
    ex_cfs.splice(0, ex_cfs.length, ...sortYearlyExpenseItems(ex_cfs, budgets, categoryGroups));
    const expenseCategorySummaries = buildYearlyExpenseCategorySummaries(categoryGroups, monthlyExpensesDetail, budgetMap);
    res.render('dashboard/yearly', {
      year,
      monthlySummary,
      monthlyExpensesDetail,
      monthlyExpenseTagDetail,
      showTagSummary,
      showCategorySummary,
      expenseCategorySummaries,
      budgetMap,
      cumulativeBudgetMap,
      ex_cfs,
      formAction: '/export/dashboard/yearly-m',
      titlePrefix: `${req.user.displayname}さん`,
      viewType: 'user',
      totalBudgets,
      mainClass: 'container-fluid dashboard-yearly-main',
      fiscalMonths,
      monthOptions,
      selectedMonth,
      budgetMonthCount,
      availableYears
    });

  } catch (err) {
    console.error('❌ 年次集計ルートエラー:', err);
    res.status(500).send('年次集計エラー');
  }
});

//年間収支実績（グループ）
router.get('/dashboard/yearly-g', async (req, res) => {
  try {
    const groupId = req.session.activeGroupId;
    const fiscalStartMonth = await getGroupFiscalStartMonth(groupId);
    const period = resolveYearlySummaryPeriod(req.query.year, req.query.month, fiscalStartMonth);
    const { year, selectedMonth, defaultYear, fiscalRange, fiscalMonths, monthOptions, budgetMonthCount } = period;
    const showTagSummary = resolveDashboardTagSummary(req, 'yearly-g');
    const showCategorySummary = resolveDashboardCategorySummary(req, 'yearly-g');
    const monthIndexMap = new Map(fiscalMonths.map((m, idx) => [m, idx + 1]));

    const result = await Finance.aggregate([
      {
        $match: {
          group: new mongoose.Types.ObjectId(groupId),
          date: {
            $gte: fiscalRange.start,
            $lt: fiscalRange.end
          }
        }
      },
      {
        $project: {
          month: { $month: { date: '$date', timezone: 'Asia/Tokyo' } },
          cf: 1,
          amount: 1,
          expense_item: 1,
          sub_tag: 1
        }
      },
      {
        $group: {
          _id: {
            month: '$month',
            cf: '$cf',
            expense_item: '$expense_item',
            sub_tag: '$sub_tag'
          },
          total: { $sum: '$amount' }
        }
      },
      {
        $sort: { '_id.month': 1 }
      }
    ]);

    const monthlySummary = {};
    const monthlyExpensesDetail = {};
    const monthlyExpenseTagDetail = {};

    for (let m = 1; m <= 12; m++) {
      monthlySummary[m] = { 支出: 0, 控除: 0, 収入: 0, 貯蓄: 0 };
      monthlyExpensesDetail[m] = {};
      monthlyExpenseTagDetail[m] = {};
    }

    result.forEach(r => {
      const { month, cf, expense_item, sub_tag } = r._id;
      const fiscalMonth = monthIndexMap.get(month);
      if (!fiscalMonth) return;
      const total = r.total;
      if (!monthlySummary[fiscalMonth][cf]) monthlySummary[fiscalMonth][cf] = 0;
      monthlySummary[fiscalMonth][cf] += total;

      if (cf === '支出' && expense_item) {
        if (!monthlyExpensesDetail[fiscalMonth][expense_item]) {
          monthlyExpensesDetail[fiscalMonth][expense_item] = 0;
        }
        monthlyExpensesDetail[fiscalMonth][expense_item] += total;
        const tag = (sub_tag || '').trim() || '他';
        if (!monthlyExpenseTagDetail[fiscalMonth][expense_item]) {
          monthlyExpenseTagDetail[fiscalMonth][expense_item] = {};
        }
        monthlyExpenseTagDetail[fiscalMonth][expense_item][tag] =
          (monthlyExpenseTagDetail[fiscalMonth][expense_item][tag] || 0) + total;
      }
    });

    const budgets = await FinanceExBudget.find({ group: groupId, year: String(year) });
    const budgetMap = {};
    const ex_cfs = [];
    for (let b of budgets) {
      budgetMap[b.expense_item] = b.budget || 0;
      if (b.expense_item && !ex_cfs.includes(b.expense_item)) {
        ex_cfs.push(b.expense_item);
      }
    }

    // === 累計予算計算: 現在月までの累計予算を計算 ===
    const cumulativeBudgetMap = {};
    for (let [item, monthlyBudget] of Object.entries(budgetMap)) {
      cumulativeBudgetMap[item] = monthlyBudget * budgetMonthCount;
    }

    // 追加: Itemsモデルからgroup一致のデータを取得し、各カテゴリ合計を算出
    const items = await fetchItemsByYear(groupId, year);
    const totalBudgets = {
      収入: 0,
      貯蓄: 0,
      控除: 0,
      支出: 0
    };
    // la_cfを正規化するマップ
    const cfMap = {
      '収入項目': '収入',
      '貯蓄項目': '貯蓄',
      '控除項目': '控除',
      '支出項目': '支出'
    };
    for (const i of items) {
      const cfKey = cfMap[i.la_cf];
      if (cfKey && cfKey !== '支出' && totalBudgets[cfKey] !== undefined) {
        totalBudgets[cfKey] += i.budget;
      }
    }

    const exBudgets = await FinanceExBudget.find({ group: groupId, year: String(year) });
    for (const ex of exBudgets) {
      totalBudgets['支出'] += ex.budget || 0;
    }
    // console.log(totalBudgets);

    let groupName = 'グループ';
    if (!req.session.groupName) {
      const group = await Group.findById(groupId);
      if (group) {
        groupName = group.group_name;
        req.session.groupName = group.group_name; // 次回以降の表示を高速化
      }
    } else {
      groupName = req.session.groupName;
    }

    const firstYear = 2022;
    const lastYear = defaultYear;
    const availableYears = Array.from({ length: Math.max(lastYear - firstYear + 1, 1) }, (_, i) => firstYear + i);
    if (!availableYears.includes(year)) {
      availableYears.push(year);
      availableYears.sort((a, b) => a - b);
    }

    const categoryGroups = await fetchExpenseCategoryGroups(groupId, year);
    ex_cfs.splice(0, ex_cfs.length, ...sortYearlyExpenseItems(ex_cfs, budgets, categoryGroups));
    const expenseCategorySummaries = buildYearlyExpenseCategorySummaries(categoryGroups, monthlyExpensesDetail, budgetMap);
    res.render('dashboard/yearly', {
      year,
      monthlySummary,
      monthlyExpensesDetail,
      monthlyExpenseTagDetail,
      showTagSummary,
      showCategorySummary,
      expenseCategorySummaries,
      budgetMap,
      cumulativeBudgetMap,
      ex_cfs,
      formAction: '/export/dashboard/yearly-g',
      titlePrefix: `${groupName}`,
      viewType: 'group',
      totalBudgets,
      mainClass: 'container-fluid dashboard-yearly-main',
      fiscalMonths,
      monthOptions,
      selectedMonth,
      budgetMonthCount,
      availableYears
    });

  } catch (err) {
    console.error('❌ 年次集計ルートエラー:', err);
    res.status(500).send('年次集計エラー');
  }
});

//年次集計結果をEXCELで出力（ビューと同じ構成）
router.get('/dashboard/yearly-m-exls', isLoggedIn, async (req, res) => {
  try {
    const groupId = req.session.activeGroupId;
    const userId = req.user._id;
    const fiscalStartMonth = await getGroupFiscalStartMonth(groupId);
    const period = resolveYearlySummaryPeriod(req.query.year, req.query.month, fiscalStartMonth);
    const { year, selectedMonth, fiscalRange, fiscalMonths, budgetMonthCount } = period;
    const showTagSummary = resolveDashboardTagSummary(req, 'yearly-m');
    const showCategorySummary = resolveDashboardCategorySummary(req, 'yearly-m');
    const monthIndexMap = new Map(fiscalMonths.map((m, idx) => [m, idx + 1]));

    const result = await Finance.aggregate([
      {
        $match: {
          group: new mongoose.Types.ObjectId(groupId),
          user: new mongoose.Types.ObjectId(userId),
          date: {
            $gte: fiscalRange.start,
            $lt: fiscalRange.end
          }
        }
      },
      {
        $project: {
          month: { $month: { date: '$date', timezone: 'Asia/Tokyo' } },
          cf: 1,
          amount: 1,
          expense_item: 1,
          sub_tag: 1
        }
      },
      {
        $group: {
          _id: {
            month: '$month',
            cf: '$cf',
            expense_item: '$expense_item',
            sub_tag: '$sub_tag'
          },
          total: { $sum: '$amount' }
        }
      },
      {
        $sort: { '_id.month': 1 }
      }
    ]);

    // 集計
    const monthlySummary = {};
    const monthlyExpensesDetail = {};
    const monthlyExpenseTagDetail = {};

    for (let m = 1; m <= 12; m++) {
      monthlySummary[m] = { 支出: 0, 控除: 0, 収入: 0, 貯蓄: 0 };
      monthlyExpensesDetail[m] = {};
      monthlyExpenseTagDetail[m] = {};
    }

    result.forEach(r => {
      const { month, cf, expense_item, sub_tag } = r._id;
      const fiscalMonth = monthIndexMap.get(month);
      if (!fiscalMonth) return;
      const total = r.total;
      if (!monthlySummary[fiscalMonth][cf]) monthlySummary[fiscalMonth][cf] = 0;
      monthlySummary[fiscalMonth][cf] += total;

      if (cf === '支出' && expense_item) {
        if (!monthlyExpensesDetail[fiscalMonth][expense_item]) {
          monthlyExpensesDetail[fiscalMonth][expense_item] = 0;
        }
        monthlyExpensesDetail[fiscalMonth][expense_item] += total;
        const tag = (sub_tag || '').trim() || '他';
        if (!monthlyExpenseTagDetail[fiscalMonth][expense_item]) monthlyExpenseTagDetail[fiscalMonth][expense_item] = {};
        monthlyExpenseTagDetail[fiscalMonth][expense_item][tag] =
          (monthlyExpenseTagDetail[fiscalMonth][expense_item][tag] || 0) + total;
      }
    });

    const budgets = await FinanceExBudget.find({ group: groupId, year: String(year) });
    const budgetMap = {};
    const ex_cfs = [];
    for (let b of budgets) {
      budgetMap[b.expense_item] = b.budget || 0;
      if (b.expense_item && !ex_cfs.includes(b.expense_item)) {
        ex_cfs.push(b.expense_item);
      }
    }

    const cfMap = {
      '収入項目': '収入',
      '貯蓄項目': '貯蓄',
      '控除項目': '控除',
      '支出項目': '支出'
    };
    const totalBudgets = {
      収入: 0,
      貯蓄: 0,
      控除: 0,
      支出: 0
    };
    const budgetItems = await fetchItemsByYear(groupId, year);
    for (const i of budgetItems) {
      const cfKey = cfMap[i.la_cf];
      if (cfKey && cfKey !== '支出') {
        totalBudgets[cfKey] += i.budget || 0;
      }
    }
    const exBudgets = await FinanceExBudget.find({ group: groupId, year: String(year) });
    for (const ex of exBudgets) {
      totalBudgets['支出'] += ex.budget || 0;
    }

    const data = [];

    const allCategoryGroups = await fetchExpenseCategoryGroups(groupId, year);
    ex_cfs.splice(0, ex_cfs.length, ...sortYearlyExpenseItems(ex_cfs, budgets, allCategoryGroups));
    const categoryGroups = showCategorySummary ? allCategoryGroups : [];
    const expenseCategorySummaries = buildYearlyExpenseCategorySummaries(categoryGroups, monthlyExpensesDetail, budgetMap);

    // ヘッダー
    const header = ['項目', '予算'];
    fiscalMonths.forEach(m => header.push(`${m}月`));
    header.push(`${selectedMonth}月まで累計`, '', '予算累計', '累計差');
    data.push(header);

    const cfList = ['収入', '貯蓄', '控除', '支出'];
    cfList.forEach(cf => {
      const row = [cf, totalBudgets[cf] || 0];
      let yearTotal = 0;
      for (let m = 1; m <= fiscalMonths.length; m++) {
        const val = monthlySummary[m]?.[cf] || 0;
        row.push(val);
        yearTotal += val;
      }
      const budgetCumulative = (totalBudgets[cf] || 0) * budgetMonthCount;
      const isIncomeOrSaving = cf === '収入' || cf === '貯蓄';
      const diff = isIncomeOrSaving ? yearTotal - budgetCumulative : budgetCumulative - yearTotal;
      row.push(yearTotal, '', budgetCumulative, diff);
      data.push(row);
    });

    // 収支
    const balanceRow = ['収支', ''];
    let yearBalance = 0;
    for (let m = 1; m <= fiscalMonths.length; m++) {
      const income = monthlySummary[m]?.['収入'] || 0;
      const save = monthlySummary[m]?.['貯蓄'] || 0;
      const dedu = monthlySummary[m]?.['控除'] || 0;
      const expe = monthlySummary[m]?.['支出'] || 0;
      const b = income - save - dedu - expe;
      balanceRow.push(b);
      yearBalance += b;
    }
    balanceRow.push(yearBalance, '', '', '');
    data.push(balanceRow);

    // 空行
    data.push([]);
    // 支出明細タイトル行
    const detailTitle = '【支出明細】';
    data.push([detailTitle]);

    if (showCategorySummary && expenseCategorySummaries.length > 0) {
      expenseCategorySummaries.forEach(category => {
        const row = [`上位カテゴリー: ${category.name}`, category.budget || 0];
        for (let m = 1; m <= fiscalMonths.length; m++) row.push(category.monthlyTotals[m] || 0);
        const budgetCumulative = (category.budget || 0) * budgetMonthCount;
        row.push(category.total || 0, '', budgetCumulative, budgetCumulative - (category.total || 0));
        data.push(row);
      });
      data.push([]);
    }

    // 支出内訳
    const expenseItemEndRows = [];
    ex_cfs.forEach(item => {
      const row = [item, budgetMap[item] || 0];
      let total = 0;
      for (let m = 1; m <= fiscalMonths.length; m++) {
        const val = monthlyExpensesDetail[m]?.[item] || 0;
        row.push(val);
        total += val;
      }
      const budgetCumulative = (budgetMap[item] || 0) * budgetMonthCount;
      const diff = budgetCumulative - total;
      row.push(total, '', budgetCumulative, diff);
      data.push(row);
      if (showTagSummary) {
        const tagSet = new Set();
        for (let m = 1; m <= fiscalMonths.length; m++) {
          Object.keys(monthlyExpenseTagDetail[m]?.[item] || {}).forEach(tag => tagSet.add(tag));
        }
        const hasNamedTag = Array.from(tagSet).some(tag => tag !== '他');
        const tagList = hasNamedTag ? Array.from(tagSet).sort((a, b) => {
          if (a === '他') return 1;
          if (b === '他') return -1;
          return a.localeCompare(b, 'ja');
        }) : [];
        tagList.forEach(tag => {
          const tagRow = [`　タグ: ${tag}`, ''];
          let tagTotal = 0;
          for (let m = 1; m <= fiscalMonths.length; m++) {
            const value = monthlyExpenseTagDetail[m]?.[item]?.[tag] || 0;
            tagRow.push(value);
            tagTotal += value;
          }
          tagRow.push(tagTotal, '', '', '');
          data.push(tagRow);
        });
      }
      if (allCategoryGroups.some(category => (category.item_names || []).includes(item))) expenseItemEndRows.push(data.length);
    });

    const os = require('os');
    const path = require('path');
    const outputDir = process.env.NODE_ENV === 'production' ? '/tmp' : path.join(os.homedir(), 'Downloads');
    const outputPath = path.join(outputDir, `${year}年度${selectedMonth}月サマリー.xlsx`);

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Yearly Summary', {
      views: [{ state: 'frozen', ySplit: 1, showGridLines: false }]
    });

    const columns = data[0].map((header, idx) => ({
      header,
      key: `c${idx}`,
      width: header === '' ? 2.5 : 12
    }));
    sheet.columns = columns;
    data.slice(1).forEach(row => {
      const rowObj = {};
      row.forEach((val, idx) => {
        rowObj[`c${idx}`] = val;
      });
      sheet.addRow(rowObj);
    });

    const headerRow = sheet.getRow(1);
    headerRow.height = 20;
    headerRow.eachCell((cell, colNumber) => {
      if (sheet.getColumn(colNumber).header === '') return;
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: '006400' } };
      cell.font = { name: 'Meiryo UI', size: 14, color: { argb: 'FFFFFFFF' }, bold: true };
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
    });

    sheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;
      row.eachCell((cell) => {
        if (!cell.font) {
          cell.font = { name: 'Meiryo UI', size: 14 };
        }
      });
    });

    let itemRowIndex = 0;
    sheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;
      const itemCell = row.getCell(1);
      const itemLabel = itemCell.value != null ? String(itemCell.value).trim() : '';
      const hasItem = itemLabel !== '';
      if (itemLabel === detailTitle) return;
      if (!hasItem) return;
      itemRowIndex += 1;
      if (itemRowIndex % 2 === 1) {
        row.eachCell((cell, colNumber) => {
          if (sheet.getColumn(colNumber).header === '') return;
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'E6F4EA' } };
        });
      }
    });

    // 上位カテゴリーのサマリー行と、その配下の項目・タグ行を同じ色で表示する。
    const categoryFillArgb = ['FFFCE4D6', 'FFC8C2A1'];
    const categoryIndexByItem = new Map();
    expenseCategorySummaries.forEach((category, categoryIndex) => {
      category.itemNames.forEach(item => {
        if (!categoryIndexByItem.has(item)) categoryIndexByItem.set(item, categoryIndex);
      });
    });
    let currentCategoryIndex = null;
    sheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;
      const itemCell = row.getCell(1);
      const itemLabel = itemCell.value != null ? String(itemCell.value).trim() : '';
      let categoryIndex = null;
      if (itemLabel.startsWith('上位カテゴリー:')) {
        const categoryName = itemLabel.slice('上位カテゴリー:'.length).trim();
        categoryIndex = expenseCategorySummaries.findIndex(category => category.name === categoryName);
        currentCategoryIndex = null;
      } else if (itemLabel.startsWith('タグ:') || itemLabel.startsWith('タグ：')) {
        categoryIndex = currentCategoryIndex;
      } else if (categoryIndexByItem.has(itemLabel)) {
        categoryIndex = categoryIndexByItem.get(itemLabel);
        currentCategoryIndex = categoryIndex;
      } else if (itemLabel && !cfList.includes(itemLabel) && itemLabel !== '収支' && itemLabel !== detailTitle) {
        currentCategoryIndex = null;
      }
      if (categoryIndex == null || categoryIndex < 0) return;
      row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
        if (sheet.getColumn(colNumber).header === '') return;
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: categoryFillArgb[categoryIndex % categoryFillArgb.length] } };
      });
    });

    sheet.eachRow((row, rowNumber) => {
      row.eachCell((cell) => {
        if (rowNumber > 1 && typeof cell.value === 'number') {
          cell.numFmt = '#,##0';
        }
      });
    });

    sheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;
      const itemCell = row.getCell(1);
      const itemLabel = itemCell.value != null ? String(itemCell.value).trim() : '';
      if (itemLabel === detailTitle) {
        itemCell.font = { name: 'Meiryo UI', size: 14, bold: true };
        itemCell.alignment = { horizontal: 'left', vertical: 'middle' };
      }
    });

    const negativeFill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'F8D7DA' } };
    const negativeFontColor = { argb: '9C0006' };
    sheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;
      row.eachCell((cell, colNumber) => {
        const itemCell = row.getCell(1);
        const itemLabel = itemCell.value != null ? String(itemCell.value).trim() : '';
        if (itemLabel === detailTitle) return;
        if (sheet.getColumn(colNumber).header === '') return;
        if (typeof cell.value === 'number' && cell.value < 0) {
          cell.fill = negativeFill;
          const baseFont = cell.font || { name: 'Meiryo UI', size: 14 };
          cell.font = { ...baseFont, color: negativeFontColor };
        }
      });
    });

    sheet.columns.forEach((col) => {
      if (col.header === '') return;
      let maxLen = String(col.header || '').length;
      col.eachCell({ includeEmpty: true }, (cell) => {
        if (cell.value == null) return;
        const text = cell.value instanceof Date ? cell.value.toISOString().slice(0, 10) : String(cell.value);
        maxLen = Math.max(maxLen, text.length);
      });
      col.width = Math.min(Math.max(maxLen + 4, 12), 40);
    });

    const thick = { style: 'thick', color: { argb: 'FF2E2E2E' } };
    const lastCol = sheet.columnCount;
    const summaryRows = cfList.length + 1; // 収入〜収支
    const summaryEndRow = 1 + summaryRows;
    const categoryStartRow = summaryEndRow + 3; // 空行+タイトル行の次から
    const categoryEndRow = expenseCategorySummaries.length > 0
      ? categoryStartRow + expenseCategorySummaries.length - 1
      : 0;
    const detailStartRow = categoryEndRow ? categoryEndRow + 2 : categoryStartRow;
    const detailEndRow = sheet.rowCount; // タグ行も含めた明細の最終行

    const applyThickBorder = (startRow, endRow) => {
      if (!endRow || endRow < startRow) return;
      for (let r = startRow; r <= endRow; r++) {
        for (let c = 1; c <= lastCol; c++) {
          const cell = sheet.getCell(r, c);
          const border = {};
          if (r === startRow) border.top = thick;
          if (r === endRow) border.bottom = thick;
          if (c === 1) border.left = thick;
          if (c === lastCol) border.right = thick;
          if (Object.keys(border).length > 0) cell.border = border;
        }
      }
    };

    applyThickBorder(1, summaryEndRow);
    applyThickBorder(categoryStartRow, categoryEndRow);
    applyThickBorder(detailStartRow, detailEndRow);
    applyYearlyExpenseItemBorders(sheet, expenseItemEndRows);

    sheet.pageSetup = {
      orientation: 'landscape',
      paperSize: 9,
      fitToPage: true,
      fitToWidth: 1,
      fitToHeight: 1
    };

    await workbook.xlsx.writeFile(outputPath);

    res.download(outputPath, `${year}年度${selectedMonth}月サマリー.xlsx`, (err) => {
      fs.unlink(outputPath, () => {});
      if (err) {
        console.error('❌ 年次Excelダウンロードエラー:', err);
      }
    });
  } catch (err) {
    console.error('❌ 年次Excel出力エラー:', err);
    res.status(500).send('年次Excel出力エラー');
  }
});

//年次集計結果をEXCELで出力（ビューと同じ構成）
router.get('/dashboard/yearly-g-exls', isLoggedIn, async (req, res) => {
  try {
    const groupId = req.session.activeGroupId;
    const fiscalStartMonth = await getGroupFiscalStartMonth(groupId);
    const period = resolveYearlySummaryPeriod(req.query.year, req.query.month, fiscalStartMonth);
    const { year, selectedMonth, fiscalRange, fiscalMonths, budgetMonthCount } = period;
    const showTagSummary = resolveDashboardTagSummary(req, 'yearly-g');
    const showCategorySummary = resolveDashboardCategorySummary(req, 'yearly-g');
    const monthIndexMap = new Map(fiscalMonths.map((m, idx) => [m, idx + 1]));

    const result = await Finance.aggregate([
      {
        $match: {
          group: new mongoose.Types.ObjectId(groupId),
          date: {
            $gte: fiscalRange.start,
            $lt: fiscalRange.end
          }
        }
      },
      {
        $project: {
          month: { $month: { date: '$date', timezone: 'Asia/Tokyo' } },
          cf: 1,
          amount: 1,
          expense_item: 1,
          sub_tag: 1
        }
      },
      {
        $group: {
          _id: {
            month: '$month',
            cf: '$cf',
            expense_item: '$expense_item',
            sub_tag: '$sub_tag'
          },
          total: { $sum: '$amount' }
        }
      },
      {
        $sort: { '_id.month': 1 }
      }
    ]);

    // 集計
    const monthlySummary = {};
    const monthlyExpensesDetail = {};
    const monthlyExpenseTagDetail = {};

    for (let m = 1; m <= 12; m++) {
      monthlySummary[m] = { 支出: 0, 控除: 0, 収入: 0, 貯蓄: 0 };
      monthlyExpensesDetail[m] = {};
      monthlyExpenseTagDetail[m] = {};
    }

    result.forEach(r => {
      const { month, cf, expense_item, sub_tag } = r._id;
      const fiscalMonth = monthIndexMap.get(month);
      if (!fiscalMonth) return;
      const total = r.total;
      if (!monthlySummary[fiscalMonth][cf]) monthlySummary[fiscalMonth][cf] = 0;
      monthlySummary[fiscalMonth][cf] += total;

      if (cf === '支出' && expense_item) {
        if (!monthlyExpensesDetail[fiscalMonth][expense_item]) {
          monthlyExpensesDetail[fiscalMonth][expense_item] = 0;
        }
        monthlyExpensesDetail[fiscalMonth][expense_item] += total;
        const tag = (sub_tag || '').trim() || '他';
        if (!monthlyExpenseTagDetail[fiscalMonth][expense_item]) monthlyExpenseTagDetail[fiscalMonth][expense_item] = {};
        monthlyExpenseTagDetail[fiscalMonth][expense_item][tag] =
          (monthlyExpenseTagDetail[fiscalMonth][expense_item][tag] || 0) + total;
      }
    });

    const budgets = await FinanceExBudget.find({ group: groupId, year: String(year) });
    const budgetMap = {};
    const ex_cfs = [];
    for (let b of budgets) {
      budgetMap[b.expense_item] = b.budget || 0;
      if (b.expense_item && !ex_cfs.includes(b.expense_item)) {
        ex_cfs.push(b.expense_item);
      }
    }

    const cfMap = {
      '収入項目': '収入',
      '貯蓄項目': '貯蓄',
      '控除項目': '控除',
      '支出項目': '支出'
    };
    const totalBudgets = {
      収入: 0,
      貯蓄: 0,
      控除: 0,
      支出: 0
    };
    const budgetItems = await fetchItemsByYear(groupId, year);
    for (const i of budgetItems) {
      const cfKey = cfMap[i.la_cf];
      if (cfKey && cfKey !== '支出') {
        totalBudgets[cfKey] += i.budget || 0;
      }
    }
    const exBudgets = await FinanceExBudget.find({ group: groupId, year: String(year) });
    for (const ex of exBudgets) {
      totalBudgets['支出'] += ex.budget || 0;
    }

    const data = [];

    const allCategoryGroups = await fetchExpenseCategoryGroups(groupId, year);
    ex_cfs.splice(0, ex_cfs.length, ...sortYearlyExpenseItems(ex_cfs, budgets, allCategoryGroups));
    const categoryGroups = showCategorySummary ? allCategoryGroups : [];
    const expenseCategorySummaries = buildYearlyExpenseCategorySummaries(categoryGroups, monthlyExpensesDetail, budgetMap);

    // ヘッダー
    const header = ['項目', '予算'];
    fiscalMonths.forEach(m => header.push(`${m}月`));
    header.push(`${selectedMonth}月まで累計`, '', '予算累計', '累計差');
    data.push(header);

    const cfList = ['収入', '貯蓄', '控除', '支出'];
    cfList.forEach(cf => {
      const row = [cf, totalBudgets[cf] || 0];
      let yearTotal = 0;
      for (let m = 1; m <= fiscalMonths.length; m++) {
        const val = monthlySummary[m]?.[cf] || 0;
        row.push(val);
        yearTotal += val;
      }
      const budgetCumulative = (totalBudgets[cf] || 0) * budgetMonthCount;
      const isIncomeOrSaving = cf === '収入' || cf === '貯蓄';
      const diff = isIncomeOrSaving ? yearTotal - budgetCumulative : budgetCumulative - yearTotal;
      row.push(yearTotal, '', budgetCumulative, diff);
      data.push(row);
    });

    // 収支
    const balanceRow = ['収支', ''];
    let yearBalance = 0;
    for (let m = 1; m <= fiscalMonths.length; m++) {
      const income = monthlySummary[m]?.['収入'] || 0;
      const save = monthlySummary[m]?.['貯蓄'] || 0;
      const dedu = monthlySummary[m]?.['控除'] || 0;
      const expe = monthlySummary[m]?.['支出'] || 0;
      const b = income - save - dedu - expe;
      balanceRow.push(b);
      yearBalance += b;
    }
    balanceRow.push(yearBalance, '', '', '');
    data.push(balanceRow);

    // 空行
    data.push([]);
    // 支出明細タイトル行
    const detailTitle = '【支出明細】';
    data.push([detailTitle]);

    if (showCategorySummary && expenseCategorySummaries.length > 0) {
      expenseCategorySummaries.forEach(category => {
        const row = [`上位カテゴリー: ${category.name}`, category.budget || 0];
        for (let m = 1; m <= fiscalMonths.length; m++) row.push(category.monthlyTotals[m] || 0);
        const budgetCumulative = (category.budget || 0) * budgetMonthCount;
        row.push(category.total || 0, '', budgetCumulative, budgetCumulative - (category.total || 0));
        data.push(row);
      });
      data.push([]);
    }

    // 支出内訳
    const expenseItemEndRows = [];
    ex_cfs.forEach(item => {
      const row = [item, budgetMap[item] || 0];
      let total = 0;
      for (let m = 1; m <= fiscalMonths.length; m++) {
        const val = monthlyExpensesDetail[m]?.[item] || 0;
        row.push(val);
        total += val;
      }
      const budgetCumulative = (budgetMap[item] || 0) * budgetMonthCount;
      const diff = budgetCumulative - total;
      row.push(total, '', budgetCumulative, diff);
      data.push(row);
      if (showTagSummary) {
        const tagSet = new Set();
        for (let m = 1; m <= fiscalMonths.length; m++) {
          Object.keys(monthlyExpenseTagDetail[m]?.[item] || {}).forEach(tag => tagSet.add(tag));
        }
        const hasNamedTag = Array.from(tagSet).some(tag => tag !== '他');
        const tagList = hasNamedTag ? Array.from(tagSet).sort((a, b) => {
          if (a === '他') return 1;
          if (b === '他') return -1;
          return a.localeCompare(b, 'ja');
        }) : [];
        tagList.forEach(tag => {
          const tagRow = [`　タグ: ${tag}`, ''];
          let tagTotal = 0;
          for (let m = 1; m <= fiscalMonths.length; m++) {
            const value = monthlyExpenseTagDetail[m]?.[item]?.[tag] || 0;
            tagRow.push(value);
            tagTotal += value;
          }
          tagRow.push(tagTotal, '', '', '');
          data.push(tagRow);
        });
      }
      if (allCategoryGroups.some(category => (category.item_names || []).includes(item))) expenseItemEndRows.push(data.length);
    });

    const os = require('os');
    const path = require('path');
    const now = new Date();
    const outputDir = process.env.NODE_ENV === 'production' ? '/tmp' : path.join(os.homedir(), 'Downloads');
    const outputPath = path.join(outputDir, `${year}年度${selectedMonth}月サマリー.xlsx`);

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Yearly Summary', {
      views: [{ state: 'frozen', ySplit: 1, showGridLines: false }]
    });

    const columns = data[0].map((header, idx) => ({
      header,
      key: `c${idx}`,
      width: header === '' ? 2.5 : 12
    }));
    sheet.columns = columns;
    data.slice(1).forEach(row => {
      const rowObj = {};
      row.forEach((val, idx) => {
        rowObj[`c${idx}`] = val;
      });
      sheet.addRow(rowObj);
    });

    const headerRow = sheet.getRow(1);
    headerRow.height = 20;
    headerRow.eachCell((cell, colNumber) => {
      if (sheet.getColumn(colNumber).header === '') return;
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: '006400' } };
      cell.font = { name: 'Meiryo UI', size: 14, color: { argb: 'FFFFFFFF' }, bold: true };
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
    });

    sheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;
      row.eachCell((cell) => {
        if (!cell.font) {
          cell.font = { name: 'Meiryo UI', size: 14 };
        }
      });
    });

    let itemRowIndex = 0;
    sheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;
      const itemCell = row.getCell(1);
      const itemLabel = itemCell.value != null ? String(itemCell.value).trim() : '';
      const hasItem = itemLabel !== '';
      if (itemLabel === detailTitle) return;
      if (!hasItem) return;
      itemRowIndex += 1;
      if (itemRowIndex % 2 === 1) {
        row.eachCell((cell, colNumber) => {
          if (sheet.getColumn(colNumber).header === '') return;
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'E6F4EA' } };
        });
      }
    });

    // 上位カテゴリーのサマリー行と、その配下の項目・タグ行を同じ色で表示する。
    const categoryFillArgb = ['FFFCE4D6', 'FFC8C2A1'];
    const categoryIndexByItem = new Map();
    expenseCategorySummaries.forEach((category, categoryIndex) => {
      category.itemNames.forEach(item => {
        if (!categoryIndexByItem.has(item)) categoryIndexByItem.set(item, categoryIndex);
      });
    });
    let currentCategoryIndex = null;
    sheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;
      const itemCell = row.getCell(1);
      const itemLabel = itemCell.value != null ? String(itemCell.value).trim() : '';
      let categoryIndex = null;
      if (itemLabel.startsWith('上位カテゴリー:')) {
        const categoryName = itemLabel.slice('上位カテゴリー:'.length).trim();
        categoryIndex = expenseCategorySummaries.findIndex(category => category.name === categoryName);
        currentCategoryIndex = null;
      } else if (itemLabel.startsWith('タグ:') || itemLabel.startsWith('タグ：')) {
        categoryIndex = currentCategoryIndex;
      } else if (categoryIndexByItem.has(itemLabel)) {
        categoryIndex = categoryIndexByItem.get(itemLabel);
        currentCategoryIndex = categoryIndex;
      } else if (itemLabel && !cfList.includes(itemLabel) && itemLabel !== '収支' && itemLabel !== detailTitle) {
        currentCategoryIndex = null;
      }
      if (categoryIndex == null || categoryIndex < 0) return;
      row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
        if (sheet.getColumn(colNumber).header === '') return;
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: categoryFillArgb[categoryIndex % categoryFillArgb.length] } };
      });
    });

    sheet.eachRow((row, rowNumber) => {
      row.eachCell((cell) => {
        if (rowNumber > 1 && typeof cell.value === 'number') {
          cell.numFmt = '#,##0';
        }
      });
    });

    sheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;
      const itemCell = row.getCell(1);
      const itemLabel = itemCell.value != null ? String(itemCell.value).trim() : '';
      if (itemLabel === detailTitle) {
        itemCell.font = { name: 'Meiryo UI', size: 14, bold: true };
        itemCell.alignment = { horizontal: 'left', vertical: 'middle' };
      }
    });

    const negativeFill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'F8D7DA' } };
    const negativeFontColor = { argb: '9C0006' };
    sheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;
      row.eachCell((cell, colNumber) => {
        const itemCell = row.getCell(1);
        const itemLabel = itemCell.value != null ? String(itemCell.value).trim() : '';
        if (itemLabel === detailTitle) return;
        if (sheet.getColumn(colNumber).header === '') return;
        if (typeof cell.value === 'number' && cell.value < 0) {
          cell.fill = negativeFill;
          const baseFont = cell.font || { name: 'Meiryo UI', size: 14 };
          cell.font = { ...baseFont, color: negativeFontColor };
        }
      });
    });

    sheet.columns.forEach((col) => {
      if (col.header === '') return;
      let maxLen = String(col.header || '').length;
      col.eachCell({ includeEmpty: true }, (cell) => {
        if (cell.value == null) return;
        const text = cell.value instanceof Date ? cell.value.toISOString().slice(0, 10) : String(cell.value);
        maxLen = Math.max(maxLen, text.length);
      });
      col.width = Math.min(Math.max(maxLen + 4, 12), 40);
    });

    const thick = { style: 'thick', color: { argb: 'FF2E2E2E' } };
    const lastCol = sheet.columnCount;
    const summaryRows = cfList.length + 1; // 収入〜収支
    const summaryEndRow = 1 + summaryRows;
    const categoryStartRow = summaryEndRow + 3; // 空行+タイトル行の次から
    const categoryEndRow = expenseCategorySummaries.length > 0
      ? categoryStartRow + expenseCategorySummaries.length - 1
      : 0;
    const detailStartRow = categoryEndRow ? categoryEndRow + 2 : categoryStartRow;
    const detailEndRow = sheet.rowCount; // タグ行も含めた明細の最終行

    const applyThickBorder = (startRow, endRow) => {
      if (!endRow || endRow < startRow) return;
      for (let r = startRow; r <= endRow; r++) {
        for (let c = 1; c <= lastCol; c++) {
          const cell = sheet.getCell(r, c);
          const border = {};
          if (r === startRow) border.top = thick;
          if (r === endRow) border.bottom = thick;
          if (c === 1) border.left = thick;
          if (c === lastCol) border.right = thick;
          if (Object.keys(border).length > 0) cell.border = border;
        }
      }
    };

    applyThickBorder(1, summaryEndRow);
    applyThickBorder(categoryStartRow, categoryEndRow);
    applyThickBorder(detailStartRow, detailEndRow);
    applyYearlyExpenseItemBorders(sheet, expenseItemEndRows);

    sheet.pageSetup = {
      orientation: 'landscape',
      paperSize: 9,
      fitToPage: true,
      fitToWidth: 1,
      fitToHeight: 1
    };

    await workbook.xlsx.writeFile(outputPath);

    res.download(outputPath, `${year}年度${selectedMonth}月サマリー.xlsx`, (err) => {
      fs.unlink(outputPath, () => {});
      if (err) {
        console.error('❌ 年次Excelダウンロードエラー:', err);
      }
    });
  } catch (err) {
    console.error('❌ 年次Excel出力エラー:', err);
    res.status(500).send('年次Excel出力エラー');
  }
});

//支出計
router.get('/monthly-chart', dashboardController.getMonthlyExpenseData);

// 月別支出明細のグラフ表示
router.get('/monthly-stacked', isLoggedIn, catchAsync(async (req, res) => {
  const groupId = new mongoose.Types.ObjectId(req.session.activeGroupId);
  const fiscalStartMonth = await getGroupFiscalStartMonth(groupId);
  const defaultYear = getFiscalYearForDate(new Date(), fiscalStartMonth) ?? new Date().getFullYear();

  // 利用可能な年を取得（支出データから）
  const yearsRaw = await Finance.aggregate([
    {
      $match: {
        group: groupId,
        cf: '支出',
        date: { $exists: true }
      }
    },
    {
      $project: {
        year: { $year: { date: "$date", timezone: "Asia/Tokyo" } },
        month: { $month: { date: "$date", timezone: "Asia/Tokyo" } }
      }
    },
  ]);
  const yearSet = new Set();
  yearsRaw.forEach((y) => {
    const fiscalYear = y.month >= fiscalStartMonth ? y.year : y.year - 1;
    yearSet.add(fiscalYear);
  });
  const budgetYears = await FinanceExBudget.distinct('year', { group: groupId });
  budgetYears.forEach((y) => {
    const num = Number(y);
    if (Number.isInteger(num)) yearSet.add(num);
  });

  if (yearSet.size === 0) {
    yearSet.add(defaultYear);
  }

  const availableYears = Array.from(yearSet).sort((a, b) => a - b);
  const maxSelectableYears = 3;
  const requestedYearsRaw = req.query.years ?? req.query.year;
  const requestedYears = Array.isArray(requestedYearsRaw)
    ? requestedYearsRaw
    : (requestedYearsRaw ? [requestedYearsRaw] : []);

  let selectedYears = requestedYears
    .map((value) => Number(value))
    .filter((year) => Number.isInteger(year))
    .filter((year, index, arr) => arr.indexOf(year) === index)
    .filter((year) => availableYears.includes(year));

  selectedYears.sort((a, b) => a - b);

  if (selectedYears.length > maxSelectableYears) {
    selectedYears = selectedYears.slice(0, maxSelectableYears);
  }

  if (selectedYears.length === 0) {
    selectedYears = [availableYears.includes(defaultYear) ? defaultYear : availableYears[availableYears.length - 1]];
  }

  // チャート用のデータ生成処理（既存ロジックを再利用）
  let yearlyCharts = [];
  if (dashboardController.generateMonthlyStackedChartData) {
    yearlyCharts = await Promise.all(selectedYears.map(async (targetYear) => {
      const { labels, datasets } = await dashboardController.generateMonthlyStackedChartData(
        groupId,
        targetYear,
        fiscalStartMonth
      );
      return { year: targetYear, labels, datasets };
    }));
  } else if (dashboardController.getMonthlyStackedExpenseData) {
    throw new Error('generateMonthlyStackedChartData関数が必要です。');
  } else {
    throw new Error('グラフ用データ生成関数が見つかりません。');
  }

  const labels = yearlyCharts[0]?.labels || getFiscalMonths(fiscalStartMonth).map((m) => `${m}月`);
  const datasets = [];
  const itemColorMap = new Map();
  yearlyCharts.forEach(({ year, datasets: yearDatasets }) => {
    yearDatasets.forEach((dataset) => {
      const itemKey = dataset.label;
      if (!itemColorMap.has(itemKey)) {
        itemColorMap.set(itemKey, dataset.backgroundColor);
      }
      datasets.push({
        ...dataset,
        label: itemKey,
        itemKey,
        fiscalYear: year,
        stack: String(year),
        backgroundColor: itemColorMap.get(itemKey)
      });
    });
  });

  res.render('dashboard/monthlyStackedChart', {
    labels,
    datasets,
    availableYears,
    selectedYears,
    maxSelectableYears
  });
}));

//年別支出明細のグラフ表示
router.get('/yearly-stacked', dashboardController.getYearlyExpenseData);

// 月次支払種別チェック（表示）
router.get('/payment-check', isLoggedIn, async (req, res) => {
  try {
    const { year, month } = parseYearMonth(req.query.ym, new Date());
    const ymValue = `${year}-${String(month).padStart(2, '0')}`;
    const selectedPaymentType = String(req.query.payment_type || '').trim();
    const userObjectId = new mongoose.Types.ObjectId(req.user._id);
    const monthStart = new Date(year, month - 1, 1, 0, 0, 0, 0);
    const monthEnd = new Date(year, month, 1, 0, 0, 0, 0);

    const [currentUser, paymentItems] = await Promise.all([
      FinanceUser.findById(req.user._id).populate('groups'),
      PaymentItem.find({
        user: userObjectId,
        isLive: true
      })
        .sort({ display_order: 1 })
        .lean()
    ]);

    const paymentTypeOptions = [];
    const seen = new Set();
    for (const item of paymentItems) {
      const name = String(item.paymentItem || '').trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      paymentTypeOptions.push(name);
    }
    if (selectedPaymentType && !seen.has(selectedPaymentType)) {
      paymentTypeOptions.push(selectedPaymentType);
    }

    let uncheckedEntries = [];
    let checkedEntries = [];
    let uncheckedTotal = 0;
    let checkedTotal = 0;

    if (selectedPaymentType) {
      const currentPath = (typeof req.originalUrl === 'string' && req.originalUrl.startsWith('/'))
        ? req.originalUrl
        : `/export/payment-check?${new URLSearchParams({ ym: ymValue, payment_type: selectedPaymentType }).toString()}`;
      const [finances, checkStatus] = await Promise.all([
        Finance.find({
          user: userObjectId,
          payment_type: selectedPaymentType,
          date: { $gte: monthStart, $lt: monthEnd }
        })
          .select('date cf income_item expense_item dedu_item saving_item content sub_tag amount')
          .sort({ date: 1, entry_date: 1, _id: 1 })
          .lean(),
        FinancePaymentTypeCheck.findOne({
          user: userObjectId,
          group: null,
          ym: ymValue,
          paymentType: selectedPaymentType
        }).lean()
      ]);

      const checkedIdSet = new Set(
        (checkStatus?.checkedFinanceIds || []).map((id) => id.toString())
      );

      finances.forEach((finance) => {
        const row = {
          id: finance._id.toString(),
          date: formatJstDate(finance.date),
          cf: String(finance.cf || ''),
          category: getFinanceCategoryLabel(finance),
          content: String(finance.content || ''),
          subTag: String(finance.sub_tag || ''),
          amount: Number(finance.amount) || 0,
          editUrl: `/finance/${finance._id.toString()}/edit?returnTo=${encodeURIComponent(currentPath)}`
        };

        if (checkedIdSet.has(row.id)) {
          checkedEntries.push(row);
          checkedTotal += row.amount;
        } else {
          uncheckedEntries.push(row);
          uncheckedTotal += row.amount;
        }
      });
    }

    return res.render('finance/paymentTypeCheck', {
      page: 'payment-check',
      currentUser,
      ymValue,
      selectedPaymentType,
      paymentTypeOptions,
      uncheckedEntries,
      checkedEntries,
      uncheckedTotal,
      checkedTotal,
      formAction: '/export/payment-check',
      toggleAction: '/export/payment-check/toggle'
    });
  } catch (err) {
    console.error('❌ 月次支払種別チェック画面エラー:', err);
    return res.status(500).send('月次支払種別チェックの表示に失敗しました');
  }
});

// 月次支払種別チェック（チェック状態更新）
router.post('/payment-check/toggle', isLoggedIn, async (req, res) => {
  try {
    const { year, month } = parseYearMonth(req.body.ym, new Date());
    const ymValue = `${year}-${String(month).padStart(2, '0')}`;
    const paymentType = String(req.body.paymentType || '').trim();
    const financeId = String(req.body.financeId || '').trim();
    const checked = req.body.checked === true
      || req.body.checked === 'true'
      || req.body.checked === 1
      || req.body.checked === '1'
      || req.body.checked === 'on';

    if (!paymentType) {
      return res.status(400).json({ ok: false, message: '支払種別が未指定です' });
    }
    if (!mongoose.Types.ObjectId.isValid(financeId)) {
      return res.status(400).json({ ok: false, message: '対象データが不正です' });
    }

    const userObjectId = new mongoose.Types.ObjectId(req.user._id);
    const monthStart = new Date(year, month - 1, 1, 0, 0, 0, 0);
    const monthEnd = new Date(year, month, 1, 0, 0, 0, 0);

    const target = await Finance.findOne({
      _id: new mongoose.Types.ObjectId(financeId),
      user: userObjectId,
      payment_type: paymentType,
      date: { $gte: monthStart, $lt: monthEnd }
    }).select('_id').lean();

    if (!target) {
      return res.status(404).json({ ok: false, message: '対象データが見つかりません' });
    }

    const filter = {
      user: userObjectId,
      group: null,
      ym: ymValue,
      paymentType
    };

    if (checked) {
      await FinancePaymentTypeCheck.findOneAndUpdate(
        filter,
        { $addToSet: { checkedFinanceIds: target._id } },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );
    } else {
      const updated = await FinancePaymentTypeCheck.findOneAndUpdate(
        filter,
        { $pull: { checkedFinanceIds: target._id } },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );
      if (updated && Array.isArray(updated.checkedFinanceIds) && updated.checkedFinanceIds.length === 0) {
        await FinancePaymentTypeCheck.deleteOne({ _id: updated._id });
      }
    }

    return res.json({ ok: true });
  } catch (err) {
    console.error('❌ 月次支払種別チェック更新エラー:', err);
    return res.status(500).json({ ok: false, message: '更新に失敗しました' });
  }
});

// 年次支払種別集計
router.get('/payment-summary-yearly', isLoggedIn, async (req, res) => {
  try {
    const groupId = req.session.activeGroupId;
    if (!groupId) {
      req.flash('error', 'アクティブなグループが選択されていません');
      return res.redirect('/group_list');
    }

    const userObjectId = new mongoose.Types.ObjectId(req.user._id);
    const groupObjectId = new mongoose.Types.ObjectId(groupId);
    const fiscalStartMonth = await getGroupFiscalStartMonth(groupId);
    const defaultYear = getFiscalYearForDate(new Date(), fiscalStartMonth) ?? new Date().getFullYear();
    const requestedYear = Number.parseInt(req.query.year, 10);
    const fiscalMonths = getFiscalMonths(fiscalStartMonth);
    const monthIndexMap = new Map(fiscalMonths.map((month, index) => [month, index]));

    const [currentUser, paymentItems, availableYearDocs] = await Promise.all([
      FinanceUser.findById(req.user._id).populate('groups'),
      PaymentItem.find({
        user: userObjectId,
        group: groupObjectId,
        isLive: true
      })
        .sort({ display_order: 1 })
        .lean(),
      Finance.aggregate([
        {
          $match: {
            user: userObjectId,
            group: groupObjectId,
            cf: '支出'
          }
        },
        {
          $project: {
            calendarYear: { $year: { date: '$date', timezone: 'Asia/Tokyo' } },
            calendarMonth: { $month: { date: '$date', timezone: 'Asia/Tokyo' } }
          }
        },
        {
          $project: {
            fiscalYear: {
              $cond: [
                { $gte: ['$calendarMonth', fiscalStartMonth] },
                '$calendarYear',
                { $subtract: ['$calendarYear', 1] }
              ]
            }
          }
        },
        {
          $group: {
            _id: '$fiscalYear'
          }
        },
        {
          $sort: {
            _id: -1
          }
        }
      ])
    ]);

    const availableYears = availableYearDocs
      .map((doc) => Number(doc?._id))
      .filter((value) => Number.isInteger(value));
    const year = availableYears.includes(requestedYear)
      ? requestedYear
      : (availableYears[0] ?? defaultYear);
    const fiscalRange = getFiscalYearRange(year, fiscalStartMonth);

    const summaryResult = await Finance.aggregate([
      {
        $match: {
          user: userObjectId,
          group: groupObjectId,
          cf: '支出',
          date: {
            $gte: fiscalRange.start,
            $lt: fiscalRange.end
          }
        }
      },
      {
        $project: {
          month: { $month: { date: '$date', timezone: 'Asia/Tokyo' } },
          payment_type: 1,
          amount: 1
        }
      },
      {
        $group: {
          _id: {
            month: '$month',
            payment_type: '$payment_type'
          },
          total: { $sum: '$amount' }
        }
      },
      {
        $sort: {
          '_id.month': 1,
          '_id.payment_type': 1
        }
      }
    ]);

    const paymentTypeOrder = [];
    const paymentTypeMetaMap = new Map();
    const ensurePaymentType = (rawValue) => {
      const key = String(rawValue || '').trim();
      if (paymentTypeMetaMap.has(key)) return paymentTypeMetaMap.get(key);
      const meta = {
        key,
        label: key || '未設定'
      };
      paymentTypeMetaMap.set(key, meta);
      paymentTypeOrder.push(key);
      return meta;
    };

    paymentItems.forEach((item) => {
      ensurePaymentType(item.paymentItem);
    });
    summaryResult.forEach((row) => {
      ensurePaymentType(row?._id?.payment_type);
    });

    const monthlyGrandTotals = Array.from({ length: 12 }, () => 0);
    const summaryRowMap = new Map(
      paymentTypeOrder.map((key) => [
        key,
        {
          paymentTypeKey: key,
          paymentTypeLabel: paymentTypeMetaMap.get(key)?.label || key || '未設定',
          monthlyTotals: Array.from({ length: 12 }, () => 0),
          yearTotal: 0
        }
      ])
    );

    summaryResult.forEach((row) => {
      const paymentTypeKey = String(row?._id?.payment_type || '').trim();
      const month = Number(row?._id?.month);
      const monthIndex = monthIndexMap.get(month);
      if (monthIndex === undefined) return;

      if (!summaryRowMap.has(paymentTypeKey)) {
        const meta = ensurePaymentType(paymentTypeKey);
        summaryRowMap.set(paymentTypeKey, {
          paymentTypeKey,
          paymentTypeLabel: meta.label,
          monthlyTotals: Array.from({ length: 12 }, () => 0),
          yearTotal: 0
        });
      }

      const total = Number(row.total) || 0;
      const targetRow = summaryRowMap.get(paymentTypeKey);
      targetRow.monthlyTotals[monthIndex] += total;
      targetRow.yearTotal += total;
      monthlyGrandTotals[monthIndex] += total;
    });

    const buildDetailUrl = ({ month, paymentTypeKey }) => {
      const params = new URLSearchParams({
        scope: 'user',
        year: String(year),
        cf: '支出'
      });
      if (month) params.set('month', String(month));
      if (paymentTypeKey) params.set('payment_type', paymentTypeKey);
      return `/export/dashboard/yearly-detail?${params.toString()}`;
    };

    const summaryRows = paymentTypeOrder.map((key) => {
      const baseRow = summaryRowMap.get(key);
      const monthCells = fiscalMonths.map((month, index) => ({
        month,
        amount: baseRow?.monthlyTotals?.[index] || 0,
        detailUrl: key ? buildDetailUrl({ month, paymentTypeKey: key }) : null
      }));
      return {
        paymentTypeKey: key,
        paymentTypeLabel: baseRow?.paymentTypeLabel || key || '未設定',
        monthCells,
        yearTotal: baseRow?.yearTotal || 0,
        totalDetailUrl: key ? buildDetailUrl({ paymentTypeKey: key }) : null
      };
    });

    const monthlyTotalCells = fiscalMonths.map((month, index) => ({
      month,
      amount: monthlyGrandTotals[index] || 0,
      detailUrl: buildDetailUrl({ month })
    }));
    const grandTotal = monthlyGrandTotals.reduce((sum, value) => sum + value, 0);

    if (availableYears.length === 0) {
      availableYears.push(year);
    }

    const fiscalPeriodLabel = `${fiscalRange.start.getFullYear()}年${fiscalRange.start.getMonth() + 1}月〜${fiscalRange.endInclusive.getFullYear()}年${fiscalRange.endInclusive.getMonth() + 1}月`;

    return res.render('finance/paymentTypeYearlySummary', {
      page: 'payment-summary-yearly',
      currentUser,
      year,
      availableYears,
      fiscalStartMonth,
      fiscalMonths,
      fiscalPeriodLabel,
      summaryRows,
      monthlyTotalCells,
      grandTotal,
      grandTotalDetailUrl: buildDetailUrl({}),
      formAction: '/export/payment-summary-yearly'
    });
  } catch (err) {
    console.error('❌ 年次支払種別集計画面エラー:', err);
    return res.status(500).send('年次支払種別集計の表示に失敗しました');
  }
});


// 年次明細（支出内訳セルのドリルダウン表示）
router.get('/dashboard/yearly-detail', isLoggedIn, async (req, res) => {
  try {
    const groupId = req.session.activeGroupId;
    if (!groupId) {
      req.flash('error', 'アクティブなグループが選択されていません');
      return res.redirect('/group_list');
    }

    const { year, month, throughMonth, item, scope, cf } = req.query;
    const { from, to, payment_type, user, sub_tag } = req.query;

    const fiscalStartMonth = await getGroupFiscalStartMonth(groupId);
    const defaultYear = getFiscalYearForDate(new Date(), fiscalStartMonth) ?? new Date().getFullYear();
    const y = parseInt(year) || defaultYear;
    const m = month ? parseInt(month) : undefined;
    const throughMonthValue = throughMonth ? parseInt(throughMonth) : undefined;
    const cfValue = cf || '支出';
    const fiscalRange = getFiscalYearRange(y, fiscalStartMonth);
    const resolvedYearForMonth = m
      ? (m >= fiscalStartMonth ? y : y + 1)
      : null;

    // 日付範囲設定
    let dateFilter = {};
    if (from || to) {
      // 明示的な絞り込みが指定されたらそれを優先
      const start = from
        ? parseJstDateStart(from)
        : (m && m >= 1 && m <= 12 ? new Date(y, m - 1, 1) : fiscalRange.start);
      const end = to
        ? parseJstDateEnd(to)
        : (m && m >= 1 && m <= 12 ? new Date(y, m, 1) : fiscalRange.endInclusive);
      if (!isNaN(start.getTime())) start.setHours(0, 0, 0, 0);
      if (!isNaN(end.getTime())) end.setHours(23, 59, 59, 999);
      dateFilter = { $gte: start, $lte: end };
    } else {
      // 年または年月の範囲
      if (m && m >= 1 && m <= 12) {
        const start = new Date(resolvedYearForMonth, m - 1, 1, 0, 0, 0, 0);
        const end = new Date(resolvedYearForMonth, m, 0, 23, 59, 59, 999);
        dateFilter = { $gte: start, $lte: end };
      } else if (throughMonthValue >= 1 && throughMonthValue <= 12) {
        const period = resolveYearlySummaryPeriod(y, throughMonthValue, fiscalStartMonth);
        const end = new Date(period.fiscalRange.end.getTime() - 1);
        dateFilter = { $gte: period.fiscalRange.start, $lte: end };
      } else {
        const start = fiscalRange.start;
        const end = fiscalRange.endInclusive;
        dateFilter = { $gte: start, $lte: end };
      }
    }

    // 明細クエリ
    const query = {
      group: new mongoose.Types.ObjectId(groupId),
      date: dateFilter,
      cf: cfValue
    };

    if (item) {
      const itemFieldByCf = {
        '支出': 'expense_item',
        '収入': 'income_item',
        '控除': 'dedu_item',
        '貯蓄': 'saving_item'
      };
      const itemField = itemFieldByCf[cfValue];
      if (itemField) {
        query[itemField] = item;
      }
    }

    // 個人スコープの場合はユーザーで絞る
    if (scope === 'user' && req.user?._id) {
      query.user = new mongoose.Types.ObjectId(req.user._id);
    }

    // 追加フィルタ: 支払種別 / 使用者
    if (payment_type && payment_type !== 'Please Choice') {
      query.payment_type = payment_type;
    }
    if (sub_tag === '__none__') {
      query.$or = [
        { sub_tag: { $exists: false } },
        { sub_tag: null },
        { sub_tag: '' }
      ];
    } else if (sub_tag && sub_tag !== 'Please Choice') {
      query.sub_tag = sub_tag;
    }
    if (user && mongoose.Types.ObjectId.isValid(user)) {
      query.user = new mongoose.Types.ObjectId(user);
    }

    // レシートから登録した明細（予算項目ごと）は、レシート 1 枚を 1 行にまとめる。
    // 項目で絞り込んだときは、その項目の分だけがまとまる（ダッシュボードの金額と一致させるため）
    const finances = groupFinanceRows(await Finance.find(query)
      .populate('user')
      .sort({ date: 1, _id: 1 }));

    const count = finances.length;
    const currentUser = await FinanceUser.findById(req.user._id).populate('groups');

    // フィルタ用の選択肢
    // 支払種別一覧（重複排除）
    const paymentItems = await PaymentItem.find({ group: groupId }).populate('user');
    const pay_cfs = Array.from(new Set(paymentItems.map(p => p.paymentItem))).sort();

    // グループメンバー
    const group = await Group.findById(groupId).populate('members');
    const whos = (group?.members || []).filter(member => isGroupServiceEnabled(member, groupId, 'finance'));
    const sub_tag_options = (await Finance.distinct('sub_tag', { group: new mongoose.Types.ObjectId(groupId) }))
      .filter(v => v && v !== 'Please Choice')
      .sort();

    return res.render('finance/search_results', {
      finances,
      count,
      page: 'yearly-detail',
      currentUser,
      enableFilterBar: true,
      filters: {
        scope, year: y, month: m, throughMonth: throughMonthValue, item, cf: cfValue,
        from: from || '', to: to || '',
        payment_type: payment_type || 'Please Choice',
        sub_tag: sub_tag || '',
        user: user || ''
      },
      pay_cfs,
      paymentSearchOptions: buildPaymentSearchOptions(paymentItems, pay_cfs, req.user._id),
      whos,
      sub_tag_options
    });
  } catch (err) {
    console.error('❌ 年次明細ドリルダウン エラー:', err);
    return res.status(500).send('年次明細の取得に失敗しました');
  }
});

// 月次明細（支出内訳セルのドリルダウン表示）
router.get('/dashboard/monthly-detail', isLoggedIn, async (req, res) => {
  try {
    const groupId = req.session.activeGroupId;
    if (!groupId) {
      req.flash('error', 'アクティブなグループが選択されていません');
      return res.redirect('/group_list');
    }

    const { year, month, item, scope, fy } = req.query;
    const { from, to, payment_type, user, cumulative, sub_tag } = req.query;

    const fiscalStartMonth = await getGroupFiscalStartMonth(groupId);
    const defaultYear = getFiscalYearForDate(new Date(), fiscalStartMonth) ?? new Date().getFullYear();
    const y = parseInt(year) || defaultYear;
    const m = month ? parseInt(month) : (new Date().getMonth() + 1);
    const resolvedYearForMonth = y;
    const selectedDate = new Date(y, m - 1, 1);
    const fyValue = Number.isInteger(Number(fy)) ? parseInt(fy) : null;
    const fiscalYear = fyValue || getFiscalYearForDate(selectedDate, fiscalStartMonth) || y;
    const fiscalRange = getFiscalYearRange(fiscalYear, fiscalStartMonth);

    // 日付範囲設定
    let dateFilter = {};
    if (from || to) {
      const start = from ? parseJstDateStart(from) : new Date(y, m - 1, 1);
      const end = to ? parseJstDateEnd(to) : new Date(y, m, 1);
      if (!isNaN(start.getTime())) start.setHours(0, 0, 0, 0);
      if (!isNaN(end.getTime())) end.setHours(23, 59, 59, 999);
      dateFilter = { $gte: start, $lte: end };
    } else if (cumulative) {
      const start = fiscalRange.start;
      const end = new Date(resolvedYearForMonth, m, 0, 23, 59, 59, 999);
      dateFilter = { $gte: start, $lte: end };
    } else {
      const start = new Date(resolvedYearForMonth, m - 1, 1, 0, 0, 0, 0);
      const end = new Date(resolvedYearForMonth, m, 0, 23, 59, 59, 999);
      dateFilter = { $gte: start, $lte: end };
    }

    // 明細クエリ（支出の指定項目）
    const query = {
      group: new mongoose.Types.ObjectId(groupId),
      date: dateFilter,
      cf: '支出'
    };

    if (item) {
      query.expense_item = item;
    }

    if (scope === 'user' && req.user?._id) {
      query.user = new mongoose.Types.ObjectId(req.user._id);
    }

    if (payment_type && payment_type !== 'Please Choice') {
      query.payment_type = payment_type;
    }
    if (sub_tag === '__none__') {
      query.$or = [
        { sub_tag: { $exists: false } },
        { sub_tag: null },
        { sub_tag: '' }
      ];
    } else if (sub_tag && sub_tag !== 'Please Choice') {
      query.sub_tag = sub_tag;
    }
    if (user && mongoose.Types.ObjectId.isValid(user)) {
      query.user = new mongoose.Types.ObjectId(user);
    }

    // レシートから登録した明細（予算項目ごと）は、レシート 1 枚を 1 行にまとめる。
    // 項目で絞り込んだときは、その項目の分だけがまとまる（ダッシュボードの金額と一致させるため）
    const finances = groupFinanceRows(await Finance.find(query)
      .populate('user')
      .sort({ date: 1, _id: 1 }));

    const count = finances.length;
    const currentUser = await FinanceUser.findById(req.user._id).populate('groups');

    // フィルタ用の選択肢
    const paymentItems = await PaymentItem.find({ group: groupId }).populate('user');
    const pay_cfs = Array.from(new Set(paymentItems.map(p => p.paymentItem))).sort();

    const group = await Group.findById(groupId).populate('members');
    const whos = (group?.members || []).filter(member => isGroupServiceEnabled(member, groupId, 'finance'));
    const sub_tag_options = (await Finance.distinct('sub_tag', { group: new mongoose.Types.ObjectId(groupId) }))
      .filter(v => v && v !== 'Please Choice')
      .sort();

    return res.render('finance/search_results', {
      finances,
      count,
      page: 'monthly-detail',
      currentUser,
      enableFilterBar: true,
      filters: {
        scope, year: y, month: m, item,
        from: from || '', to: to || '',
        payment_type: payment_type || 'Please Choice',
        sub_tag: sub_tag || '',
        user: user || ''
      },
      pay_cfs,
      paymentSearchOptions: buildPaymentSearchOptions(paymentItems, pay_cfs, req.user._id),
      whos,
      sub_tag_options
    });
  } catch (err) {
    console.error('❌ 月次明細ドリルダウン エラー:', err);
    return res.status(500).send('月次明細の取得に失敗しました');
  }
});

module.exports = router;
