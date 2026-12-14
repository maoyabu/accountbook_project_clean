// AI の読み取り結果を、ルールで読んだ合計・税・明細候補と突き合わせて検算する。
// 「明細合計（値引き後）＋外税＝レシート合計」になるかを確かめ、合わない場合は
// 読み落とした行の追加や税の計算方法（切り捨て・四捨五入・切り上げ）を試す。

const { trailingAmount, DISCOUNT_RE } = require('./parser');

const toInt = (value) => {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? n : 0;
};
const sum = (values) => values.reduce((total, v) => total + v, 0);
const clamp01 = (value) => Math.max(0, Math.min(1, Number.isFinite(Number(value)) ? Number(value) : 0.5));

// 行に書かれている数字（金額の確認用）
const numbersInLine = (line = '') => (String(line).match(/\d{1,7}/g) || []).map(Number);

// 日付は AI の読みを基本にする。ただし月日が同じで年だけ違うときは、和暦の換算違いなので
// レシートの文字から直接読んだ日付（令和 N 年＝2018＋N 年）を使う
const chooseDate = (aiDate = '', parsedDate = '') => {
  const valid = /^\d{4}-\d{2}-\d{2}$/;
  if (!valid.test(aiDate || '')) return parsedDate || '';
  if (valid.test(parsedDate || '') && aiDate.slice(5) === parsedDate.slice(5) && aiDate.slice(0, 4) !== parsedDate.slice(0, 4)) return parsedDate;
  return aiDate;
};

const normalizeItems = (aiItems = [], lines = []) => {
  const seen = new Set();
  const items = [];
  aiItems.forEach((raw) => {
    const name = String(raw?.name || '').trim();
    let quantity = Number(raw?.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0) quantity = 1;
    let unitPrice = toInt(raw?.unit_price);
    let amount = toInt(raw?.amount);
    if (!amount && unitPrice) amount = Math.round(unitPrice * quantity);
    if (!unitPrice && amount) unitPrice = Math.round(amount / quantity);
    const discount = Math.abs(toInt(raw?.discount));
    const lineNo = Number.isInteger(raw?.line_no) ? raw.line_no : -1;
    if (!name || amount === 0) return;

    // AI が同じ行を二重に出したものは 1 件にする
    const key = `${lineNo}|${name}|${amount}|${discount}`;
    if (seen.has(key)) return;
    seen.add(key);

    const notes = raw?.note ? [String(raw.note)] : [];
    let confidence = clamp01(raw?.confidence);
    const nearby = lineNo >= 0 && lines.length > 0 ? lines.slice(lineNo, lineNo + 3).flatMap(numbersInLine) : null;

    // 「2個 264」のように個数の横の金額が行の合計なのに、AI が単価とみなして掛け算した場合は書かれた金額に戻す
    if (nearby && quantity > 1 && amount > 0 && unitPrice > 0 && !nearby.includes(amount) && nearby.includes(unitPrice)
      && Math.abs(Math.round(unitPrice * quantity) - amount) <= 1) {
      amount = unitPrice;
      unitPrice = Math.round(amount / quantity);
      notes.push('個数の横の金額を行の合計として読みました');
    }

    // 数量×単価が金額と合わないときは、合計と照合される金額を正として数量か単価を直す
    if (amount > 0 && Math.abs(Math.round(unitPrice * quantity) - amount) > 1) {
      if (unitPrice === amount && quantity > 0) {
        unitPrice = Math.round(amount / quantity); // ガソリンの「27.16L」などで、行の金額を単価に入れていた
      } else if (unitPrice > 0 && amount % unitPrice === 0 && amount / unitPrice <= 999) {
        quantity = amount / unitPrice; // 「5個」を「51個」と読んだ、「2コ」を 1 個とした など
      }
    }

    // 金額が、その商品の行（または続く 2 行）に本当に書かれているか
    if (nearby && !nearby.includes(Math.abs(amount))) {
      confidence = Math.min(confidence, 0.4);
      notes.push('金額がレシートの該当行に見つかりません');
    }
    if (quantity !== 1 && Math.abs(Math.round(unitPrice * quantity) - amount) > 1) {
      confidence = Math.min(confidence, 0.5);
      notes.push(`数量×単価（${quantity}×${unitPrice}）と金額（${amount}）が合いません`);
    }

    items.push({
      lineNo,
      name,
      quantity,
      unitPrice,
      amount,
      discount,
      price: amount - discount,
      taxRate: [8, 10].includes(raw?.tax_rate) ? raw.tax_rate : 0,
      category: String(raw?.category || ''),
      confidence,
      notes,
      source: 'ai'
    });
  });
  return items;
};

// ルールで読んだ税の行から、外税の合計を決める（「外税8% 80」と「外税計 80」の二重計上を避ける）
const pickParsedTax = (taxes = [], kind) => {
  const list = taxes.filter(t => t.kind === kind && t.amount > 0);
  if (list.length === 0) return null;
  const rated = list.filter(t => t.rate);
  const byRate = new Map();
  rated.forEach(t => { if (!byRate.has(t.rate)) byRate.set(t.rate, t.amount); });
  if (byRate.size > 0) {
    return { total: sum([...byRate.values()]), breakdown: [...byRate.entries()].map(([rate, amount]) => ({ rate, amount })) };
  }
  return { total: list[0].amount, breakdown: [{ rate: 0, amount: list[0].amount }] };
};

const computeTax = (items, defaultRate, mode) => {
  const byRate = new Map();
  items.forEach((item) => {
    const rate = item.taxRate || defaultRate;
    byRate.set(rate, (byRate.get(rate) || 0) + item.price);
  });
  const round = { floor: Math.floor, round: Math.round, ceil: Math.ceil }[mode];
  const breakdown = [...byRate.entries()].map(([rate, base]) => ({ rate, amount: round((base * rate) / 100) }));
  return { total: sum(breakdown.map(b => b.amount)), breakdown };
};

// 合計に合う外税を探す。候補は「レシートに書かれた税額」→「AI が読んだ税額」→「計算した税額」の順
const taxCandidates = ({ taxMode, parsedTax, aiTax, items, defaultRate }) => {
  const list = [];
  if (taxMode === 'internal') {
    list.push({ total: 0, breakdown: [], source: 'internal' });
    return list;
  }
  if (parsedTax) list.push({ ...parsedTax, source: 'receipt' });
  if (aiTax && aiTax.total > 0) list.push({ ...aiTax, source: 'ai' });
  ['floor', 'round', 'ceil'].forEach(mode => list.push({ ...computeTax(items, defaultRate, mode), source: `computed:${mode}` }));
  if (taxMode !== 'external') list.push({ total: 0, breakdown: [], source: 'none' });
  return list;
};

const describeTaxSource = (source) => ({
  receipt: 'レシートの記載',
  ai: 'AI の読み取り',
  'computed:floor': '税率から計算（切り捨て）',
  'computed:round': '税率から計算（四捨五入）',
  'computed:ceil': '税率から計算（切り上げ）',
  internal: '内税（合計に含まれる）',
  none: 'なし'
}[source] || source);

// AI の明細が参照していない「金額のある行」
const uncoveredCandidates = (candidates = [], items = []) => {
  const covered = new Set();
  items.forEach((item) => {
    if (item.lineNo < 0) return;
    covered.add(item.lineNo);
    candidates.forEach((c) => {
      if (c.lineNo > item.lineNo && c.lineNo <= item.lineNo + 2 && [item.amount, item.discount, item.unitPrice].includes(c.amount)) {
        covered.add(c.lineNo);
      }
    });
  });
  return candidates.filter(c => !covered.has(c.lineNo) && !c.amountOnly && !c.negative);
};

const nameFromLine = (text) => String(text || '')
  .replace(/([-△▲])?\s*¥?\s*\d{1,7}\s*円?\s*[※*★☆軽外内非TX]{0,2}\s*\)?\s*$/, '')
  .replace(/\s{2,}/g, ' ')
  .trim() || '（名称不明）';

// 部分和（読み落とした行の組み合わせ）を探す。行は多くないので全探索で十分
const findSubset = (candidates, target, maxSize = 3) => {
  const n = Math.min(candidates.length, 20);
  const search = (start, remaining, picked) => {
    if (remaining === 0 && picked.length > 0) return picked;
    if (picked.length >= maxSize || remaining < 0) return null;
    for (let i = start; i < n; i += 1) {
      const found = search(i + 1, remaining - candidates[i].amount, [...picked, candidates[i]]);
      if (found) return found;
    }
    return null;
  };
  return target > 0 ? search(0, target, []) : null;
};

const reconcileReceipt = ({ ai = {}, parsed = {}, lines = [], defaultRate = 10 } = {}) => {
  const warnings = (Array.isArray(ai.warnings) ? ai.warnings : []).map(String).filter(Boolean);
  let items = normalizeItems(ai.items, lines);

  // 商品に結びつかない値引き
  (ai.receipt_discounts || []).forEach((discount) => {
    const amount = Math.abs(toInt(discount?.amount));
    if (!amount) return;
    items.push({
      lineNo: Number.isInteger(discount?.line_no) ? discount.line_no : -1,
      name: String(discount?.name || '値引').trim() || '値引',
      quantity: 1,
      unitPrice: -amount,
      amount: -amount,
      discount: 0,
      price: -amount,
      taxRate: 0,
      category: '',
      confidence: 0.8,
      notes: [],
      source: 'ai',
      isDiscount: true
    });
  });

  // 合計
  const parsedTotal = parsed.total?.value || null;
  const aiTotal = Number.isInteger(ai.total) && ai.total > 0 ? ai.total : null;

  // 税の扱い：ルールで内税と分かればそれを優先する
  let taxMode = parsed.taxMode && parsed.taxMode !== 'unknown' ? parsed.taxMode : (ai.tax_mode || 'unknown');
  if (taxMode === 'mixed') taxMode = ai.tax_mode === 'internal' ? 'internal' : 'external';

  const parsedTax = pickParsedTax(parsed.taxes, 'external');
  const aiExternal = (ai.external_taxes || []).filter(t => toInt(t?.amount) > 0);
  const aiTax = aiExternal.length
    ? { total: sum(aiExternal.map(t => toInt(t.amount))), breakdown: aiExternal.map(t => ({ rate: t.rate, amount: toInt(t.amount) })) }
    : null;

  const attempt = (currentItems, total) => {
    const itemTotal = sum(currentItems.map(i => i.price));
    const candidates = taxCandidates({ taxMode, parsedTax, aiTax, items: currentItems.filter(i => !i.isDiscount), defaultRate });
    const match = total ? candidates.find(c => itemTotal + c.total === total) : null;
    return { itemTotal, candidates, match };
  };

  // 合計の候補（ルールと AI が違う場合は、明細と合う方を採る）
  const totals = [...new Set([parsedTotal, aiTotal].filter(Boolean))];
  let total = totals[0] || null;
  let result = attempt(items, total);
  for (const candidate of totals) {
    const tried = attempt(items, candidate);
    if (tried.match) { total = candidate; result = tried; break; }
  }
  if (parsedTotal && aiTotal && parsedTotal !== aiTotal) {
    warnings.push(`合計の読み取りが ${parsedTotal}円 と ${aiTotal}円 で分かれました。${total}円 を採用しています。`);
  }

  // 合わない場合：AI が読み落とした「金額のある行」を足すと合うか
  if (!result.match && total) {
    const missing = uncoveredCandidates(parsed.itemCandidates, items);
    for (const taxOption of result.candidates) {
      const diff = total - (result.itemTotal + taxOption.total);
      const subset = findSubset(missing, diff);
      if (subset) {
        const added = subset.map(c => ({
          lineNo: c.lineNo,
          name: nameFromLine(c.text),
          quantity: 1,
          unitPrice: c.amount,
          amount: c.amount,
          discount: 0,
          price: c.amount,
          taxRate: /[※*★☆軽]/.test(c.marker || '') ? 8 : 0,
          category: '',
          confidence: 0.3,
          notes: ['AI が読み落とした可能性がある行を追加しました。内容を確認してください'],
          source: 'recovered'
        }));
        const retried = attempt([...items, ...added], total);
        if (retried.match) {
          items = [...items, ...added].sort((a, b) => a.lineNo - b.lineNo);
          result = retried;
          warnings.push(`読み落としていた ${added.length}件の明細を追加して、合計と一致させました。`);
          break;
        }
      }
    }
  }

  // それでも合わない場合：レシートにある値引き行を AI が見落としていないか
  if (!result.match && total) {
    const discountLines = (parsed.itemCandidates || []).filter(c => c.negative || DISCOUNT_RE.test(c.text));
    const applied = new Set(items.flatMap(i => [i.discount, -i.price]).filter(Boolean));
    const unapplied = discountLines.filter(c => !applied.has(c.amount));
    for (const taxOption of result.candidates) {
      const diff = (result.itemTotal + taxOption.total) - total;
      const line = unapplied.find(c => c.amount === diff);
      if (!line) continue;
      const target = [...items].reverse().find(i => i.lineNo >= 0 && i.lineNo < line.lineNo && !i.isDiscount && i.price > line.amount);
      if (!target) continue;
      target.discount += line.amount;
      target.price -= line.amount;
      target.notes.push(`値引き ${line.amount}円 を反映しました`);
      result = attempt(items, total);
      if (result.match) {
        warnings.push('値引きの行を反映して、合計と一致させました。');
        break;
      }
    }
  }

  // それでも合わない場合：整備の請求書のように「部品代」「技術料」と金額の欄が 2 つある行で、
  // AI が片方の欄しか読んでいないか（差額と同じ数字が、その明細の行に別の欄として書かれているか）
  if (!result.match && total && lines.length > 0) {
    for (const taxOption of result.candidates) {
      const diff = total - (result.itemTotal + taxOption.total);
      if (diff < 10) continue;
      const targets = items.filter(i => i.lineNo >= 0 && !i.isDiscount && i.amount !== diff && i.unitPrice !== diff
        && numbersInLine(lines[i.lineNo]).includes(diff));
      if (targets.length !== 1) continue;
      const [target] = targets;
      target.amount += diff;
      target.price += diff;
      target.unitPrice = Math.round(target.amount / target.quantity);
      target.notes.push(`同じ行の別の欄にある ${diff}円 を加えました（部品代と技術料など）`);
      result = attempt(items, total);
      if (result.match) {
        warnings.push('1行に金額の欄が 2 つある明細を合算して、合計と一致させました。');
        break;
      }
    }
  }

  const tax = result.match || result.candidates[0] || { total: 0, breakdown: [], source: 'none' };
  const computedTotal = result.itemTotal + tax.total;
  const difference = total ? total - computedTotal : null;

  if (!total) {
    warnings.push('レシートの合計金額を読み取れませんでした。合計金額を入力してください。');
  } else if (!result.match) {
    warnings.push(`明細合計 ${result.itemTotal}円 ＋ 外税 ${tax.total}円 ＝ ${computedTotal}円 で、レシート合計 ${total}円 と ${Math.abs(difference)}円 ずれています。`);
    // 差額と同じ金額の明細は、重複や読み違いの可能性がある
    const suspects = items.filter(i => Math.abs(i.price) === Math.abs(difference));
    suspects.forEach(i => {
      i.confidence = Math.min(i.confidence, 0.4);
      i.notes.push(`差額（${Math.abs(difference)}円）と同じ金額です。重複・読み落としを確認してください`);
    });
  } else if (tax.source.startsWith('computed')) {
    warnings.push(`外税はレシートから読み取れなかったため、${describeTaxSource(tax.source)}しました。`);
  }

  // 値引き行（行末がマイナス）で AI が拾っていないものは注意を出す
  const leftover = uncoveredCandidates(parsed.itemCandidates, items);
  if (!result.match && leftover.length > 0) {
    warnings.push(`明細になっていない金額のある行があります：${leftover.slice(0, 5).map(c => `「${c.text}」`).join('、')}`);
  }

  return {
    storeName: String(ai.store_name || '').trim(),
    date: chooseDate(ai.date, parsed.date),
    total,
    taxMode: taxMode === 'unknown' ? (tax.total > 0 ? 'external' : 'internal') : taxMode,
    externalTax: tax.total,
    taxBreakdown: tax.breakdown,
    taxSource: tax.source,
    taxSourceLabel: describeTaxSource(tax.source),
    items: items.map(item => ({ ...item, note: item.notes.join(' / ') })),
    itemTotal: result.itemTotal,
    computedTotal,
    difference,
    isConsistent: Boolean(total && result.match),
    warnings
  };
};

// 検算が合わなかったときに AI へ伝える文
const buildRevisionFeedback = (reconciled) => {
  const lines = [
    '検算が合いません。',
    `明細合計（値引き後） ${reconciled.itemTotal}円 ＋ 外税 ${reconciled.externalTax}円 ＝ ${reconciled.computedTotal}円 ですが、レシート合計は ${reconciled.total ?? '不明'}円 です（差額 ${reconciled.difference ?? '不明'}円）。`,
    '画像とレシートの行をもう一度上から確認し、読み落とした商品・二重に数えた商品・値引き・数量・税（外税か内税か、税額）・合計の読み違いを直して、全体を出し直してください。'
  ];
  return lines.join('\n');
};

module.exports = {
  reconcileReceipt,
  buildRevisionFeedback,
  computeTax,
  normalizeItems,
  trailingAmount
};
