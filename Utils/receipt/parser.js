// レシートの行から、合計・小計・税・日付・明細候補をルールで抜き出す（AI を使わない部分）。
// AI の結果を検算したり、AI が落とした明細を見つけたりするのに使う。

const normalizeLine = (line) => String(line ?? '')
  .normalize('NFKC')
  .replace(/[\\]\s*(?=\d)/g, '¥') // ¥ が \ と読まれることがある
  .replace(/(\d)\s*[,，.]\s*(?=\d{3}(?!\d))/g, '$1') // 1,280 / 1, 280 / 1.280 → 1280
  .replace(/[−–—ｰ‐]/g, '-')
  .replace(/[ \t　]+/g, ' ')
  .trim();

const NOISE_RE = /(TEL|電話|〒|住所|営業時間|登録番号|T\d{13}|レジ\s*(No|番号|\d)|責任者|担当|No\.|領収|毎度|ありがとう|またのご来店|お問い?合わせ|URL|www\.|\.com|\.jp|返品|交換|お客様|ご来店)/i;
const PAYMENT_RE = /(お?預(り|かり)|お?釣り?|釣銭|おつり|ｵﾂﾘ|現金|クレジット|ｸﾚｼﾞｯﾄ|電子マネー|ﾎﾟｲﾝﾄ|ポイント|残高|PayPay|ペイペイ|交通系|QUICPay|カード|ｶｰﾄﾞ|支払(方法|区分)|承認|会員|伝票|取引|端末)/i;
const SUBTOTAL_RE = /小\s*計/;
const TOTAL_RE = /(合\s*計|お?買(上|い)げ?\s*(合計|計|金額)|総\s*合\s*計|お?支払(い)?\s*(合計|金額|額)|ご?請求(額|金額)|税込\s*合計)/;
const NOT_TOTAL_RE = /(税|値引|割引|対象|ポイント|ﾎﾟｲﾝﾄ|点数|数量|個数|小\s*計)/;
const TAX_RE = /(外\s*税|内\s*税|消\s*費\s*税|税\s*額|税\s*等|\btax\b)/i;
const DISCOUNT_RE = /(値\s*引|割\s*引|ﾈﾋﾞｷ|ネビキ|ﾜﾘﾋﾞｷ|クーポン|ｸｰﾎﾟﾝ|OFF|おつとめ品|見切|特価値引)/i;

// 行末の金額（例: "牛乳 1L   198※" → 198）
const trailingAmount = (line) => {
  if (/\d\s*%\s*$/.test(line) || /\d{1,2}:\d{2}\s*$/.test(line)) return null;
  const match = line.match(/(^|[^\d.])([-△▲])?\s*¥?\s*(\d{1,7})\s*(円)?\s*([※*★☆軽外内非TＸX]{0,2})\s*\)?\s*$/);
  if (!match) return null;
  // 日付や電話番号の末尾は金額ではない
  if (/\d[\/\-]\d{1,2}[\/\-]?\s*$/.test(line.slice(0, match.index + match[1].length))) return null;
  const value = Number(match[3]);
  if (!Number.isFinite(value)) return null;
  return { value, negative: Boolean(match[2]), marker: match[5] || '' };
};

// 行の中の「税」の後ろにある金額
const amountAfter = (line, re) => {
  const match = line.match(new RegExp(`${re.source}[^\\d¥-]{0,12}¥?\\s*(\\d{1,7})`, re.flags));
  return match ? Number(match[match.length - 1]) : null;
};

const taxRateOf = (line) => {
  const match = line.match(/(10|8)\s*%/);
  return match ? Number(match[1]) : null;
};

const isValidDate = (y, m, d) => {
  const date = new Date(Date.UTC(y, m - 1, d));
  return y >= 2000 && y <= 2100 && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
};
const formatDate = (y, m, d) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

// レシート内の日付をすべて集めて 1 つ選ぶ。
// OCR が「2026」を「2016」と読み違えることがあるので、最初に見つかったものではなく
// 「何度も出てくる日付」→「今日以前でいちばん新しい日付」の順で選ぶ（車検の期限など未来の日付は後回し）
const extractDate = (lines, now = new Date()) => {
  const found = [];
  const add = (y, mo, d) => { if (isValidDate(y, mo, d)) found.push(formatDate(y, mo, d)); };
  for (const line of lines) {
    for (const m of line.matchAll(/(20\d{2})\s*[年\/\-.]\s*(\d{1,2})\s*[月\/\-.]\s*(\d{1,2})/g)) add(+m[1], +m[2], +m[3]);
    for (const m of line.matchAll(/(令和|R)\s*(\d{1,2}|元)\s*[年.\/]\s*(\d{1,2})\s*[月.\/]\s*(\d{1,2})/g)) {
      add(2018 + (m[2] === '元' ? 1 : Number(m[2])), +m[3], +m[4]);
    }
    for (const m of line.matchAll(/(?<![\d\-])(\d{2})[\/.](\d{1,2})[\/.](\d{1,2})(?![\d\-])/g)) add(2000 + Number(m[1]), +m[2], +m[3]);
  }
  if (found.length === 0) return '';
  const today = formatDate(now.getFullYear(), now.getMonth() + 1, now.getDate());
  const counts = new Map();
  found.forEach(d => counts.set(d, (counts.get(d) || 0) + 1));
  const ranked = [...counts.entries()].sort((a, b) => {
    if (b[1] !== a[1]) return b[1] - a[1];
    const aPast = a[0] <= today; const bPast = b[0] <= today;
    if (aPast !== bPast) return aPast ? -1 : 1;
    return aPast ? b[0].localeCompare(a[0]) : found.indexOf(a[0]) - found.indexOf(b[0]);
  });
  return ranked[0][0];
};

const parseReceiptLines = (rawLines = []) => {
  const lines = rawLines.map(normalizeLine).filter(Boolean);
  const result = {
    lines,
    date: extractDate(lines),
    total: null,
    subtotal: null,
    taxes: [],
    taxMode: 'unknown',
    itemCandidates: [],
    summaryStart: lines.length
  };

  const amountOnLineOrNext = (index) => {
    const own = trailingAmount(lines[index]);
    if (own) return { ...own, lineNo: index };
    const next = lines[index + 1];
    // 合計の金額が大きな文字で次の行に出ることがある
    if (next && /^[¥\s]*\d{1,7}\s*円?$/.test(next)) return { ...trailingAmount(next), lineNo: index + 1 };
    return null;
  };

  lines.forEach((line, index) => {
    if (SUBTOTAL_RE.test(line) && !result.subtotal) {
      const amount = amountOnLineOrNext(index);
      if (amount) result.subtotal = { value: amount.value, lineNo: index };
      result.summaryStart = Math.min(result.summaryStart, index);
      return;
    }
    if (TOTAL_RE.test(line) && !NOT_TOTAL_RE.test(line.replace(TOTAL_RE, ''))) {
      const amount = amountOnLineOrNext(index);
      if (amount && !result.total) result.total = { value: amount.value, lineNo: index };
      result.summaryStart = Math.min(result.summaryStart, index);
      return;
    }
    if (TAX_RE.test(line) && !DISCOUNT_RE.test(line)) {
      const internal = /内\s*(消費)?税|税込|\(内/.test(line);
      const external = /外\s*(消費)?税|税抜/.test(line);
      const amount = amountAfter(line, /税\s*(?:額|等)?/) ?? trailingAmount(line)?.value ?? null;
      const base = amountAfter(line, /対象(?:額|金額)?/);
      if (amount !== null && amount !== base) {
        result.taxes.push({
          lineNo: index,
          kind: internal ? 'internal' : (external ? 'external' : 'unknown'),
          rate: taxRateOf(line),
          amount,
          base
        });
      }
      if (index > 0 && result.itemCandidates.length > 0) result.summaryStart = Math.min(result.summaryStart, index);
    }
  });

  // 税の扱い
  const hasInternal = lines.some(line => /内\s*(消費)?税|税込|\(内/.test(line));
  const hasExternal = lines.some(line => /外\s*(消費)?税|税抜|本体価格/.test(line));
  if (hasExternal && !hasInternal) result.taxMode = 'external';
  else if (hasInternal && !hasExternal) result.taxMode = 'internal';
  else if (hasInternal && hasExternal) result.taxMode = 'mixed';
  else if (result.subtotal && result.total && result.taxes.length > 0) {
    const taxSum = result.taxes.reduce((sum, t) => sum + t.amount, 0);
    if (result.subtotal.value + taxSum === result.total.value) result.taxMode = 'external';
    else if (result.subtotal.value === result.total.value) result.taxMode = 'internal';
  }
  // 種類が分からない税額は、全体の扱いに合わせる
  result.taxes.forEach((tax) => {
    if (tax.kind === 'unknown') tax.kind = result.taxMode === 'internal' ? 'internal' : 'external';
  });

  // 明細候補：集計部より上で、行末に金額がある行
  lines.slice(0, result.summaryStart).forEach((line, index) => {
    if (NOISE_RE.test(line) || PAYMENT_RE.test(line) || TAX_RE.test(line)) return;
    const amount = trailingAmount(line);
    if (!amount || amount.value === 0) return;
    if (/^\s*[¥\d\s]*$/.test(line) && amount.value > 0 && !DISCOUNT_RE.test(line)) {
      // 金額だけの行は、直前の商品名の続きとして扱う
      result.itemCandidates.push({ lineNo: index, text: line, amount: amount.value, negative: amount.negative, amountOnly: true });
      return;
    }
    result.itemCandidates.push({
      lineNo: index,
      text: line,
      amount: amount.value,
      negative: amount.negative || DISCOUNT_RE.test(line),
      marker: amount.marker
    });
  });

  return result;
};

module.exports = {
  normalizeLine,
  trailingAmount,
  extractDate,
  parseReceiptLines,
  DISCOUNT_RE
};
