// 管理画面「利用ログ・アクセス解析」の検索・絞り込み条件。
// URL のパラメータは「タブ名_項目名」（例: login_q, history_status）。タブごとに独立して保持する。

const LOG_TABS = ['login', 'page', 'action', 'jobs', 'history'];

const CHOICES = {
  loginResult: ['success', 'failure'],
  jobStatus: ['success', 'warning', 'failure'],
  historyKind: ['job', 'system', 'error'],
  historyStatus: ['problem', 'success', 'warning', 'failure', 'info']
};

const MAX_KEYWORD_LENGTH = 100;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const str = (value) => (typeof value === 'string' ? value.trim() : '');
const keyword = (value) => str(value).slice(0, MAX_KEYWORD_LENGTH);
const dateKey = (value) => {
  const v = str(value);
  return DATE_RE.test(v) && !Number.isNaN(new Date(`${v}T00:00:00+09:00`).getTime()) ? v : '';
};
const choice = (value, allowed) => (allowed.includes(str(value)) ? str(value) : '');

const parseLogFilters = (query = {}) => {
  const get = (tab, field) => query[`${tab}_${field}`];
  return {
    login: {
      q: keyword(get('login', 'q')),
      from: dateKey(get('login', 'from')),
      to: dateKey(get('login', 'to')),
      result: choice(get('login', 'result'), CHOICES.loginResult)
    },
    page: {
      q: keyword(get('page', 'q')),
      from: dateKey(get('page', 'from')),
      to: dateKey(get('page', 'to'))
    },
    action: {
      q: keyword(get('action', 'q')),
      from: dateKey(get('action', 'from')),
      to: dateKey(get('action', 'to')),
      action: keyword(get('action', 'action'))
    },
    jobs: {
      status: choice(get('jobs', 'status'), CHOICES.jobStatus)
    },
    history: {
      q: keyword(get('history', 'q')),
      from: dateKey(get('history', 'from')),
      to: dateKey(get('history', 'to')),
      kind: choice(get('history', 'kind'), CHOICES.historyKind),
      // serverStatus=problem は以前のリンク用
      status: choice(get('history', 'status') || (query.serverStatus === 'problem' ? 'problem' : ''), CHOICES.historyStatus)
    }
  };
};

const resolveActiveTab = (query = {}) => {
  if (LOG_TABS.includes(query.tab)) return query.tab;
  if (query.tab === 'server') return 'jobs'; // 以前のリンク用
  if (query.serverStatus === 'problem') return 'history';
  return 'login';
};

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// キーワードは空白区切りの AND 検索。各語はいずれかの項目に部分一致すればよい。
const keywordCondition = (q, fields) => {
  const words = q.split(/\s+/).filter(Boolean);
  if (words.length === 0) return null;
  const perWord = words.map((word) => {
    const re = new RegExp(escapeRegex(word), 'i');
    return { $or: fields.map(field => ({ [field]: re })) };
  });
  return perWord.length === 1 ? perWord[0] : { $and: perWord };
};

// 日付は日本時間の日付として扱い、to はその日の終わりまで含める
const dateCondition = (from, to) => {
  const range = {};
  if (from) range.$gte = new Date(`${from}T00:00:00+09:00`);
  if (to) range.$lt = new Date(new Date(`${to}T00:00:00+09:00`).getTime() + 24 * 60 * 60 * 1000);
  return Object.keys(range).length ? range : null;
};

const combine = (base, ...conditions) => {
  const extra = conditions.filter(Boolean);
  return extra.length ? { $and: [base, ...extra] } : base;
};

const withDate = (f) => {
  const range = dateCondition(f.from, f.to);
  return range ? { timestamp: range } : null;
};

const buildLoginQuery = (f) => combine(
  { type: 'login' },
  keywordCondition(f.q, ['username', 'ip']),
  withDate(f),
  f.result === 'success' ? { success: true } : null,
  f.result === 'failure' ? { success: { $ne: true } } : null
);

const buildPageQuery = (f) => combine(
  { type: 'page' },
  keywordCondition(f.q, ['username', 'page', 'ip']),
  withDate(f)
);

const buildActionQuery = (f) => combine(
  { type: 'action' },
  keywordCondition(f.q, ['username', 'action', 'target', 'ip']),
  withDate(f),
  f.action ? { action: f.action } : null
);

const buildJobsMatch = (f) => combine({ kind: 'job' }, f.status ? { status: f.status } : null);

const buildHistoryQuery = (f) => {
  let status = null;
  if (f.status === 'problem') status = { status: { $in: ['failure', 'warning'] } };
  else if (f.status) status = { status: f.status };
  const base = f.kind ? { kind: f.kind } : {};
  return combine(
    base,
    keywordCondition(f.q, ['name', 'summary', 'errorMessage', 'errorDetails', 'path', 'username']),
    withDate(f),
    status
  );
};

const isFiltered = (f) => Object.values(f).some(Boolean);

// 他のタブの条件を残したまま URL を作る。omitTab を指定するとそのタブの条件を外す（クリア用）。
const toQueryString = (filters, { tab, omitTab } = {}) => {
  const params = new URLSearchParams();
  if (tab) params.set('tab', tab);
  for (const [t, values] of Object.entries(filters)) {
    if (t === omitTab) continue;
    for (const [field, value] of Object.entries(values)) {
      if (value) params.set(`${t}_${field}`, value);
    }
  }
  const qs = params.toString();
  return qs ? `?${qs}` : '';
};

// フォーム送信時に他のタブの条件を引き継ぐための hidden 項目
const hiddenFieldsExcept = (filters, tab) => Object.entries(filters)
  .filter(([t]) => t !== tab)
  .flatMap(([t, values]) => Object.entries(values)
    .filter(([, value]) => value)
    .map(([field, value]) => ({ name: `${t}_${field}`, value })));

module.exports = {
  LOG_TABS,
  parseLogFilters,
  resolveActiveTab,
  buildLoginQuery,
  buildPageQuery,
  buildActionQuery,
  buildJobsMatch,
  buildHistoryQuery,
  isFiltered,
  toQueryString,
  hiddenFieldsExcept
};
