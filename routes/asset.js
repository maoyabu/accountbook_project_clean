const FinanceUser = require('../models/users');
const express = require('express');
const router = express.Router();
const Asset = require('../models/assets');
const Group = require('../models/groups');
const AssetInventory = require('../models/assetInventory');
const { ensureAuthenticated } = require('../middleware');
const { isLoggedIn, logAction } = require('../middleware');
const passport = require('passport');
const crypto = require('crypto');
const mongoose = require('mongoose');

//selectedの選択肢をここで定義
const asset_cfs = ['Please Choice','金融資産','実物資産','無形資産','負債'];
const current_assets = ['Please Choice','預貯金','定期預金','為替','小切手','株式','投資信託','債権','生命保険','その他流動資産'];
const fixed_assets = ['Please Choice','土地・建物','株式','債権','生命保険','定期預金','その他固定資産'];
const intangible_assets = ['Please Choice','著作権','商標権','特許','その他無形資産'];
const debt = ['Please Choice','住宅ローン','自動車ローン','その他ローン','その他負債'];
const monetary_units = ['Please Choice','円','$','数量',];

const assetCollator = new Intl.Collator('ja', { numeric: true });
function compareAssets(a, b) {
  const order = value => Number.isFinite(value.displayOrder) ? value.displayOrder : Infinity;
  const category = value => { const i = asset_cfs.indexOf(value.asset_cf); return i > 0 ? i : asset_cfs.length; };
  return order(a) - order(b) || category(a) - category(b) ||
    (a.asset_cf === '金融資産' && b.asset_cf === '金融資産' ? assetCollator.compare(a.asset_item || '', b.asset_item || '') : 0) ||
    assetCollator.compare(a.content || '', b.content || '') ||
    assetCollator.compare(String(a.asset || a._id || ''), String(b.asset || b._id || ''));
}

// 並び順はアクティブなグループ内の資産だけに保存する。
router.post('/order', ensureAuthenticated, async (req, res) => {
  try {
    const group = req.session.activeGroupId;
    if (!group) return res.status(403).json({ ok: false, message: 'グループを選択してください' });
    const ids = req.body.ids;
    if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string' || !mongoose.Types.ObjectId.isValid(id)) || new Set(ids).size !== ids.length)
      return res.status(400).json({ ok: false, message: '並び順が無効です' });
    const assets = await Asset.find({ group });
    const existing = new Set(assets.map(asset => String(asset._id)));
    if (ids.length !== existing.size || ids.some(id => !existing.has(id)))
      return res.status(409).json({ ok: false, message: '資産一覧が変更されています。再読み込みしてください' });
    await Asset.bulkWrite(ids.map((id, displayOrder) => ({ updateOne: {
      filter: { _id: id, group }, update: { $set: { displayOrder } }
    } })));
    return res.json({ ok: true });
  } catch (err) {
    console.error('資産並び順の保存エラー:', err);
    res.status(500).json({ ok: false, message: '並び順を保存できませんでした' });
  }
});

const QUARTER_MONTHS = [2, 5, 8, 11]; // 3, 6, 9, 12

// 棚卸しを行える直近（かつ過ぎていない）四半期の開始月を返す。3/6/9/12基準。
const getQuarterStart = (date) => {
  const month = date.getMonth();
  const passed = QUARTER_MONTHS.filter((m) => m <= month);
  if (passed.length) {
    return new Date(date.getFullYear(), passed[passed.length - 1], 1);
  }
  // まだ3月に到達していない場合は前年12月を返す
  return new Date(date.getFullYear() - 1, QUARTER_MONTHS[QUARTER_MONTHS.length - 1], 1);
};

const formatYearMonth = (date) => {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
};

const getMonthStart = (date) => new Date(date.getFullYear(), date.getMonth(), 1);

//資産登録画面・編集画面　表示
// 資産登録画面の表示

// 資産一覧表示
router.get('/', ensureAuthenticated, (req, res) => {
  const query = new URLSearchParams();
  if (req.query.assetId && mongoose.Types.ObjectId.isValid(req.query.assetId)) query.set('assetId', req.query.assetId);
  if (req.query.open === 'create') query.set('open', 'create');
  res.redirect('/asset/display' + (query.size ? '?' + query.toString() : ''));
});

function validateAssetInput(req, res, next) {
  if (!req.session.activeGroupId) return res.status(403).json({ ok: false, message: 'グループを選択してください' });
  const items = { 金融資産: current_assets, 実物資産: fixed_assets, 無形資産: intangible_assets, 負債: debt };
  const { asset_cf, asset_item, amount, content, monetary_unit } = req.body;
  if (!Object.prototype.hasOwnProperty.call(items, asset_cf) || !items[asset_cf].includes(asset_item) || asset_item === 'Please Choice' ||
      !String(content || '').trim() || !monetary_units.includes(monetary_unit) || monetary_unit === 'Please Choice' ||
      amount == null || String(amount).trim() === '' || !Number.isFinite(Number(amount))) {
    return res.status(400).json({ ok: false, message: '区分・項目・内容・数量／金額・単位を確認してください' });
  }
  if (req.params.id && !mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ ok: false, message: '無効な資産IDです' });
  next();
}

// 資産登録
router.post('/create', ensureAuthenticated, validateAssetInput, async (req, res) => {
    const activeGroupId = req.session.activeGroupId;
    if (!activeGroupId) {
        req.flash('error', 'アクティブなグループが選択されていません');
        return res.redirect('/group_list');
    }

    try {
      const { asset_cf, asset_item, code, content, amount, monetary_unit } = req.body;

      const newAsset = new Asset({
        asset_cf,
        asset_item,
        code,
        content,
        amount,
        monetary_unit,
        user: req.user._id,
        createdBy: req.user._id,
        updatedBy: req.user._id,
        group: activeGroupId,
        entry_date: new Date(),
        update_date: new Date(),
        secure_note: req.body.secure_note // will be encrypted via schema pre-save
      });
  
      await newAsset.save();
      await logAction({ req, action: '登録', target: '資産管理' });
      if (req.get('Accept') === 'application/json') return res.json({ ok: true });
      res.redirect('/asset/display#assetList');
    } catch (err) {
      console.error(err);
      if (req.get('Accept') === 'application/json') return res.status(500).json({ ok: false, message: '登録中にエラーが発生しました' });
      res.status(500).send('登録中にエラーが発生しました。');
    }
});  

// 資産削除
router.delete('/:id', ensureAuthenticated, async (req, res) => {
    try {
      if (!req.session.activeGroupId || !mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).send('無効な資産です');
      await Asset.deleteOne({ _id: req.params.id, group: req.session.activeGroupId });
      await logAction({ req, action: '削除', target: '資産管理' });
      res.redirect('/asset/display#assetList');
    } catch (err) {
      console.error(err);
      res.status(500).send('削除中にエラーが発生しました。');
    }
});

//資産の編集画面の表示
router.get('/edit/:id', ensureAuthenticated, async (req, res) => {
  try {
    if (!req.session.activeGroupId) return res.redirect('/group_list');
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).send('無効な資産IDです');
    const asset = await Asset.findOne({ _id: req.params.id, group: req.session.activeGroupId });
    if (!asset) {
      req.flash('error', '資産が見つかりません');
      return res.redirect('/asset');
    }
    return res.redirect(`/asset/display?assetId=${asset._id}#assetList`);
  } catch (err) {
    console.error(err);
    res.status(500).send('編集画面の表示中にエラーが発生しました。');
  }
});

//資産の更新処理
router.post('/update/:id', ensureAuthenticated, validateAssetInput, async (req, res) => {
  try {
    const { asset_cf, asset_item, code, content, amount, monetary_unit, secure_note } = req.body;
    const registrant = req.body.createdBy;
    if (registrant !== undefined) {
      if (!mongoose.Types.ObjectId.isValid(registrant) || !await Group.exists({
        _id: req.session.activeGroupId,
        $or: [{ members: registrant }, { createdBy: registrant }]
      })) return res.status(400).json({ ok: false, message: '登録者はグループのメンバーから選択してください' });
    }

    const result = await Asset.findOneAndUpdate(
      { _id: req.params.id, group: req.session.activeGroupId },
      {
        asset_cf,
        asset_item,
        code,
        content,
        amount,
        monetary_unit,
        ...(registrant !== undefined ? { createdBy: registrant } : {}),
        ...(secure_note !== undefined ? { secure_note } : {}), // 未編集の機密情報は維持する
        amountEditedAt: new Date(),
        update_date: new Date(),
        updatedBy: req.user._id
      }
    );

    if (!result) {
      console.error('更新対象の資産が見つかりませんでした。');
      if (req.get('Accept') === 'application/json') return res.status(404).json({ ok: false, message: '資産が見つかりません' });
      return res.status(404).send('資産が見つかりません');
    }

    await logAction({ req, action: '更新', target: '資産管理' });
    if (req.get('Accept') === 'application/json') return res.json({ ok: true });
    res.redirect('/asset/display#assetList');
  } catch (err) {
    console.error('更新エラー内容:', err);
    if (req.get('Accept') === 'application/json') return res.status(500).json({ ok: false, message: '更新中にエラーが発生しました' });
    res.status(500).send('更新中にエラーが発生しました。');
  }
});

// USDなどの通貨コードを受け取って円レートを取得
//資産状況画面表示
//axiosを使ってUSD　→　円の換算
const axios = require('axios');
let cheerioInstance;
const getCheerio = () => {
  if (!cheerioInstance) {
    cheerioInstance = require('cheerio');
  }
  return cheerioInstance;
};

// 日経からスクレイピングして前日の終値を取得する
async function getExchangeRate(code) {
    if (code === '$') {
      const url = 'https://www.nikkei.com/markets/worldidx/chart/usdjpy/';
      try {
        const response = await axios.get(url);
        const html = response.data;
        const $ = getCheerio().load(html);
        const rateText = $('span.m-trend_economic_table_value.a-tar').first().text().replace(/,/g, '');
        const rate = parseFloat(rateText);
        if (!isNaN(rate)) {
        //   console.log('為替レート取得成功（Nikkei）:', rate);
          return rate;
        } else {
          throw new Error('為替レートの数値変換に失敗');
        }
      } catch (err) {
        console.error('為替レート取得エラー（Nikkei）:', err.message);
        return 150; // fallback
      }
    }
    return 1;
  }

async function getStockPriceFromNIkkei(stockCode) {
  const url = `https://www.nikkei.com/nkd/company/history/dprice/?scode=${stockCode}&ba=1`;
  try {
    const response = await axios.get(url);
    const html = response.data;
    const $ = getCheerio().load(html);
    const priceText = $('dd.m-stockPriceElm_value.now').first().text().replace(/[,円\s]/g, '');
    const price = parseFloat(priceText);
    if (!isNaN(price)) {
      //console.log(`日経から株価取得成功 (${stockCode}):`, price);
      return price;
    } else {
      throw new Error('株価が数値に変換できません');
    }
  } catch (err) {
    console.error(`株価取得エラー（日経, ${stockCode}）:`, err.message);
    return 1;
  }
}
const isStockQuantityAsset = (asset) => asset.asset_item === '株式' && asset.monetary_unit === '数量';
const isFxAsset = (asset) => asset.asset_item === '為替';
// 株価・為替レートによって評価額が変わる（数量で管理する）資産か
const isVariableAsset = (asset) => isFxAsset(asset) || (isStockQuantityAsset(asset) && Boolean(asset.code));

// 表示時点の評価単価（為替レート・株価）。可変でない資産は null。
async function getCurrentUnitPrice(asset, rateCache = {}, stockCache = {}) {
  if (isFxAsset(asset)) {
    const code = asset.code || '$';
    if (!(code in rateCache)) {
      rateCache[code] = await getExchangeRate(code);
    }
    return rateCache[code];
  }
  if (isStockQuantityAsset(asset) && asset.code) {
    if (!(asset.code in stockCache)) {
      stockCache[asset.code] = await getStockPriceFromNIkkei(asset.code);
    }
    return stockCache[asset.code];
  }
  return null;
}

// 円換算の計算を共通化（quantity を省略すると登録内容の数量・金額を使う）
async function calculateAssetYen(asset, rateCache = {}, stockCache = {}, quantity = asset.amount) {
  const unitPrice = await getCurrentUnitPrice(asset, rateCache, stockCache);
  return Math.round(Number(quantity || 0) * (unitPrice ?? 1));
}

// 棚卸し日を基準に株価を取得（なければ最新）
async function getStockPriceAtDate(stockCode, targetDate) {
  if (!stockCode) return 1;
  const year = targetDate.getFullYear();
  const url = `https://kabuoji3.com/stock/${stockCode}/${year}/`;
  try {
    const response = await axios.get(url);
    const $ = getCheerio().load(response.data);
    let chosen = null;
    const targetTime = targetDate.getTime();

    $('table.stock_table tbody tr').each((_, tr) => {
      const tds = $(tr).find('td');
      if (tds.length < 5) return;
      const dateStr = $(tds[0]).text().trim();
      const priceStr = $(tds[4]).text().replace(/,/g, '').trim() || $(tds[1]).text().replace(/,/g, '').trim();
      const parsed = new Date(dateStr);
      const price = parseFloat(priceStr);
      if (isNaN(parsed) || isNaN(price)) return;
      const time = parsed.getTime();
      if (time <= targetTime && chosen === null) {
        chosen = price;
      }
    });

    if (chosen !== null && !isNaN(chosen)) {
      return chosen;
    }
  } catch (err) {
    console.error(`株価履歴取得エラー（${stockCode}）:`, err.message);
  }
  // fallback to latest
  return getStockPriceFromNIkkei(stockCode);
}

const getMonthEnd = (monthStart) => new Date(monthStart.getFullYear(), monthStart.getMonth() + 1, 0, 23, 59, 59);

// 棚卸し時点の評価単価と評価日時。
// 当月の棚卸しは現在の株価・レート、過去月の株価はその月末時点の終値で評価する。
// 為替は過去レートの取得元がないため、常に保存時点のレートで評価する。
async function getInventoryValuation(asset, targetMonth, caches, now = new Date()) {
  if (!isVariableAsset(asset)) return { unitPrice: null, valuedAt: null };
  const isPastMonth = targetMonth.getTime() < getMonthStart(now).getTime();
  if (isPastMonth && isStockQuantityAsset(asset)) {
    const cacheKey = `${asset.code}-${formatYearMonth(targetMonth)}`;
    if (!(cacheKey in caches.stockDate)) {
      caches.stockDate[cacheKey] = await getStockPriceAtDate(asset.code, getMonthEnd(targetMonth));
    }
    return { unitPrice: caches.stockDate[cacheKey], valuedAt: getMonthEnd(targetMonth) };
  }
  const unitPrice = await getCurrentUnitPrice(asset, caches.rate, caches.stock);
  return { unitPrice, valuedAt: now };
}

// 棚卸し履歴をグラフ用の配列に整形
function buildInventoryChartData(inventories = []) {
  const labels = [];
  const series = {
    financial: [],
    physical: [],
    intangible: [],
    debt: [],
    total: []
  };

  inventories.forEach((inv) => {
    const totals =
      inv.totalByCf instanceof Map ? Object.fromEntries(inv.totalByCf) : inv.totalByCf || {};
    const financial = totals['金融資産'] || 0;
    const physical = totals['実物資産'] || 0;
    const intangible = totals['無形資産'] || 0;
    const debt = totals['負債'] || 0;
    const total = financial + physical + intangible + debt;

    labels.push(
      `${inv.inventoryMonth.getFullYear()}年${String(inv.inventoryMonth.getMonth() + 1).padStart(2, '0')}月`
    );
    series.financial.push(financial);
    series.physical.push(physical);
    series.intangible.push(intangible);
    series.debt.push(debt);
    series.total.push(total);
  });

  return { labels, series };
}

// 棚卸し告知（棚卸し翌月の1ヶ月間表示）
function getInventoryCallout(now = new Date()) {
  const year = now.getFullYear();
  const candidates = [
    new Date(year - 1, 11, 1), // 前年12月
    new Date(year, 2, 1), // 3月
    new Date(year, 5, 1), // 6月
    new Date(year, 8, 1), // 9月
    new Date(year, 11, 1) // 12月
  ];

  for (const invMonth of candidates) {
    const displayMonth = new Date(invMonth.getFullYear(), invMonth.getMonth() + 1, 1);
    if (
      displayMonth.getFullYear() === now.getFullYear() &&
      displayMonth.getMonth() === now.getMonth()
    ) {
      return {
        monthValue: formatYearMonth(invMonth),
        label: `${invMonth.getFullYear()}年${String(invMonth.getMonth() + 1).padStart(2, '0')}月`,
        displayMonth
      };
    }
  }
  return null;
}

// 棚卸し画面の表示
router.get('/inventory', ensureAuthenticated, async (req, res) => {
  try {
    const groupId = req.session.activeGroupId;
    if (!groupId) {
      req.flash('error', 'アクティブなグループが選択されていません');
      return res.redirect('/group_list');
    }
    const monthParam = req.query.month;
    const now = new Date();
    const parsedMonth = monthParam ? new Date(`${monthParam}-01`) : null;
    const latestAllowedMonth = getMonthStart(now);
    const targetMonth = parsedMonth && !isNaN(parsedMonth) ? getMonthStart(parsedMonth) : latestAllowedMonth;

    if (targetMonth.getTime() > latestAllowedMonth.getTime()) {
      req.flash('error', '未来の年月は指定できません。対象月を切り替えました。');
      return res.redirect(`/asset/inventory?month=${formatYearMonth(latestAllowedMonth)}`);
    }

    const assets = (await Asset.find({ group: groupId })).sort(compareAssets);
    const latestInventory = await AssetInventory.findOne({ group: groupId }).sort({ inventoryMonth: -1 }).populate('updatedBy', 'username displayname').populate('items.updatedBy', 'username displayname');
    const targetInventory = await AssetInventory.findOne({ group: groupId, inventoryMonth: targetMonth }).populate('updatedBy', 'username displayname').populate('items.updatedBy', 'username displayname');
    const previousInventory = await AssetInventory.findOne({
      group: groupId,
      inventoryMonth: { $lt: targetMonth }
    }).sort({ inventoryMonth: -1 }).populate('updatedBy', 'username displayname').populate('items.updatedBy', 'username displayname');
    const prefillInventory = targetInventory || previousInventory;
    const caches = { rate: {}, stock: {}, stockDate: {} };
    const inventoryRows = [];

    for (const asset of assets) {
      const fromInventory = prefillInventory?.items?.find((item) => item.asset?.toString() === asset._id.toString());
      const isStockQuantity = isStockQuantityAsset(asset);
      const isFxQuantity = isFxAsset(asset);
      const amountFallback = isStockQuantity
        ? (typeof fromInventory?.amount === 'number' && !isNaN(fromInventory.amount) ? fromInventory.amount : asset.amount ?? 0)
        : isFxQuantity
        ? (typeof fromInventory?.amount === 'number' && !isNaN(fromInventory.amount) ? fromInventory.amount : asset.amount ?? 0)
        : (typeof fromInventory?.amountYen === 'number' && !isNaN(fromInventory.amountYen) ? fromInventory.amountYen : asset.amount ?? 0);
      let amountYen = 0;

      if (fromInventory) {
        amountYen = fromInventory.amountYen;
      } else if (isStockQuantity || isFxQuantity) {
        // 数量（株数・外貨）を棚卸し時点の単価で換算
        const { unitPrice } = await getInventoryValuation(asset, targetMonth, caches);
        amountYen = Math.round(Number(amountFallback || 0) * (unitPrice ?? 1));
      } else {
        amountYen = await calculateAssetYen(asset, caches.rate, caches.stock);
      }

      inventoryRows.push({
        asset,
        amountYen,
        amount: amountFallback,
        isStockQuantity,
        isFxQuantity,
        itemUpdatedBy: fromInventory?.updatedBy,
        itemUpdatedAt: fromInventory?.updatedAt
      });
    }

    const inventoryTitle = `${targetMonth.getFullYear()}年${String(targetMonth.getMonth() + 1).padStart(2, '0')}月の棚卸`;

    const currentUserDisplay = req.user?.displayname || req.user?.username || '';

    res.render('assets/inventory', {
      inventoryRows,
      asset_cfs,
      targetMonthValue: formatYearMonth(targetMonth),
      targetInventory,
      latestInventory,
      previousInventory,
      inventoryTitle,
      latestAllowedMonth,
      currentUserDisplay
    });
  } catch (err) {
    console.error(err);
    res.status(500).send('棚卸し画面の表示中にエラーが発生しました。');
  }
});

// 棚卸しの保存
router.post('/inventory', ensureAuthenticated, async (req, res) => {
  try {
    const groupId = req.session.activeGroupId;
    if (!groupId) {
      req.flash('error', 'アクティブなグループが選択されていません');
      return res.redirect('/group_list');
    }
    const { inventoryMonth, items } = req.body;
    if (!inventoryMonth) {
      req.flash('error', '棚卸し対象の年月を指定してください。');
      return res.redirect('/asset/inventory');
    }

    const monthDate = new Date(`${inventoryMonth}-01`);
    const targetMonth = getMonthStart(monthDate);
    const latestAllowedMonth = getMonthStart(new Date());

    if (isNaN(monthDate) || targetMonth.getTime() > latestAllowedMonth.getTime()) {
      req.flash('error', '未来の年月は指定できません。');
      return res.redirect(`/asset/inventory?month=${formatYearMonth(latestAllowedMonth)}`);
    }
    const rawItems = Array.isArray(items) ? items : Object.values(items || {});
    const assetIds = rawItems.map((i) => i.asset).filter(Boolean);
    const assetDocs = await Asset.find({ group: groupId, _id: { $in: assetIds } });
    const assetMap = new Map(assetDocs.map((doc) => [doc._id.toString(), doc]));

    const snapshotItems = [];
    const totalByCf = { '金融資産': 0, '実物資産': 0, '無形資産': 0, '負債': 0 };
    let totalYen = 0;
    const caches = { rate: {}, stock: {}, stockDate: {} };
    const savedAt = new Date();

    rawItems.forEach((input) => {
      const asset = assetMap.get(String(input.asset));
      if (!asset) return;
      const isStockQuantity = isStockQuantityAsset(asset);
      const isFxQuantity = isFxAsset(asset);
      const quantity = Number(input.amount);
      const amountYenInput = Number(input.amountYen);
      const amountValue = isStockQuantity || isFxQuantity ? (isNaN(quantity) ? 0 : quantity) : (isNaN(amountYenInput) ? 0 : amountYenInput);

      snapshotItems.push({
        asset: asset._id,
        asset_cf: asset.asset_cf,
        asset_item: asset.asset_item,
        code: asset.code,
        content: asset.content,
        amount: amountValue,
        amountYen: 0, // 後でセット
        updatedBy: req.user._id,
        updatedAt: new Date()
      });
    });

    // 株式・為替（数量入力）は棚卸し時点の単価で換算し、単価と評価日時も保存する。
    // 保存した評価額は後から再計算しない（過去の棚卸しは棚卸し時点の評価額のまま残す）。
    for (const item of snapshotItems) {
      const asset = assetMap.get(String(item.asset));
      if (!asset) continue;
      if (isStockQuantityAsset(asset) || isFxAsset(asset)) {
        const { unitPrice, valuedAt } = await getInventoryValuation(asset, targetMonth, caches, savedAt);
        item.amountYen = Math.round(Number(item.amount || 0) * (unitPrice ?? 1));
        if (unitPrice != null) {
          item.unitPrice = unitPrice;
          item.valuedAt = valuedAt;
        }
      } else {
        item.amountYen = item.amount;
      }

      totalYen += item.amountYen;
      if (totalByCf[asset.asset_cf] !== undefined) {
        totalByCf[asset.asset_cf] += item.amountYen;
      }
    }

    const existing = await AssetInventory.findOne({ group: groupId, inventoryMonth: targetMonth });
    let savedInventory = existing;

    if (existing) {
      existing.items = snapshotItems;
      existing.totalYen = totalYen;
      existing.totalByCf = totalByCf;
      existing.updatedBy = req.user._id;
      await existing.save();
    } else {
      savedInventory = await AssetInventory.create({
        group: groupId,
        inventoryMonth: targetMonth,
        items: snapshotItems,
        totalYen,
        totalByCf,
        createdBy: req.user._id,
        updatedBy: req.user._id
      });
    }

    await logAction({ req, action: '棚卸し保存', target: '資産管理' });
    req.flash('success', '棚卸しを保存しました。');
    res.redirect(`/asset/history/${savedInventory._id}`);
  } catch (err) {
    console.error(err);
    res.status(500).send('棚卸しの保存中にエラーが発生しました。');
  }
});

// 資産棚卸し履歴
router.get('/history', ensureAuthenticated, async (req, res) => {
  try {
    const groupId = req.session.activeGroupId;
    if (!groupId) {
      req.flash('error', 'アクティブなグループが選択されていません');
      return res.redirect('/group_list');
    }
    const inventories = await AssetInventory.find({ group: groupId })
      .sort({ inventoryMonth: -1 })
      .populate('updatedBy', 'username displayname')
      .populate('items.updatedBy', 'username displayname');

    const history = inventories.map((inv) => {
      const totalByCf = inv.totalByCf instanceof Map ? Object.fromEntries(inv.totalByCf) : inv.totalByCf || {};
      const sortedItems = [...inv.items].sort((a, b) => {
        if (a.asset_cf === b.asset_cf) {
          return (a.asset_item || '').localeCompare(b.asset_item || '');
        }
        return (a.asset_cf || '').localeCompare(b.asset_cf || '');
      });
      return {
        id: inv._id,
        label: `${inv.inventoryMonth.getFullYear()}年${String(inv.inventoryMonth.getMonth() + 1).padStart(2, '0')}月`,
        totalYen: inv.totalYen,
        totalByCf,
        updatedAt: inv.updatedAt,
        updatedBy: inv.updatedBy,
        items: sortedItems
      };
    });

    const chartData = buildInventoryChartData(inventories.slice().sort((a, b) => a.inventoryMonth - b.inventoryMonth));
    res.render('assets/history', { history, chartData: JSON.stringify(chartData) });
  } catch (err) {
    console.error(err);
    res.status(500).send('履歴の取得中にエラーが発生しました。');
  }
});

// 資産履歴グラフ
router.get('/history/graph', ensureAuthenticated, async (req, res) => {
  try {
    const groupId = req.session.activeGroupId;
    if (!groupId) {
      req.flash('error', 'アクティブなグループが選択されていません');
      return res.redirect('/group_list');
    }
    const inventories = await AssetInventory.find({ group: groupId }).sort({ inventoryMonth: 1 });

    const chartData = buildInventoryChartData(inventories);

    res.render('assets/historyGraph', {
      chartData: JSON.stringify(chartData)
    });
  } catch (err) {
    console.error(err);
    res.status(500).send('グラフ表示中にエラーが発生しました。');
  }
});
//myTopに資産概要の表示
router.get('/history/:id', ensureAuthenticated, async (req, res) => {
  try {
    if (!req.session.activeGroupId) return res.redirect('/group_list');
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).send('無効な棚卸IDです');
    const inventory = await AssetInventory.findOne({ _id: req.params.id, group: req.session.activeGroupId })
      .populate('updatedBy', 'username displayname').populate('items.updatedBy', 'username displayname');
    if (!inventory) return res.status(404).send('棚卸履歴が見つかりません');
    const currentAssets = await Asset.find({ group: req.session.activeGroupId });
    const orders = new Map(currentAssets.map(asset => [String(asset._id), asset.displayOrder]));
    const items = [...(inventory.items || [])].map(item => ({
      ...(item.toObject ? item.toObject() : item), displayOrder: orders.get(String(item.asset))
    })).sort(compareAssets);
    res.render('assets/historyDetail', { inventory, items, monthValue: formatYearMonth(inventory.inventoryMonth) });
  } catch (err) {
    console.error('棚卸詳細の取得エラー:', err);
    res.status(500).send('棚卸詳細を表示できませんでした');
  }
});

async function renderAssetOverview(req, res, exportExcel = false) {
    try {
        const groupId = req.session.activeGroupId;
        if (!groupId) {
          req.flash('error', 'アクティブなグループが選択されていません');
          return res.redirect('/group_list');
        }
        const assets = await Asset.find({ group: groupId })
          .populate('user', 'username displayname')
          .populate('createdBy', 'username displayname').populate('updatedBy', 'username displayname');
        const inventories = await AssetInventory.find({ group: groupId }).sort({ inventoryMonth: 1 });
        const latestInventory = inventories[inventories.length - 1] || null;
        const latestInventoryItems = new Map(
          (latestInventory?.items || []).map(item => [String(item.asset), item])
        );
        const rateCache = {};
        const stockPrices = {};
        let totalYen = 0;
        const totalByCf = { 金融資産: 0, 実物資産: 0, 無形資産: 0, 負債: 0 };
        const assetDisplayList = [];
        for (const asset of assets) {
          const snapshotItem = latestInventoryItems.get(String(asset._id));
          const snapshotDate = latestInventory?.updatedAt || snapshotItem?.updatedAt || latestInventory?.inventoryMonth;
          const editedAfterInventory = asset.amountEditedAt &&
            (!snapshotDate || new Date(asset.amountEditedAt) > new Date(snapshotDate));
          const inventoryItem = editedAfterInventory ? null : snapshotItem;
          const displayAsset = asset.toObject();
          // 棚卸し済みの資産は最新の棚卸しの数量・金額を表示する。
          // 株式・為替など可変な資産は、その数量を表示時点の株価・レートで評価する。
          // 最新の棚卸しに含まれない資産・棚卸し後に編集した資産は登録内容から計算する。
          if (inventoryItem) {
            displayAsset.amount = inventoryItem.amount;
            displayAsset.update_date = inventoryItem.updatedAt || latestInventory.updatedAt;
          }
          const isVariable = isVariableAsset(asset);
          displayAsset.isCurrentValuation = isVariable;
          let amountYen;
          if (isVariable) {
            amountYen = await calculateAssetYen(asset, rateCache, stockPrices, displayAsset.amount);
          } else {
            amountYen = inventoryItem
              ? inventoryItem.amountYen
              : await calculateAssetYen(asset, rateCache, stockPrices);
          }
          totalYen += amountYen;
          if (Object.prototype.hasOwnProperty.call(totalByCf, asset.asset_cf)) totalByCf[asset.asset_cf] += amountYen;
          assetDisplayList.push({ ...displayAsset, amountYen });
        }
        const collator = new Intl.Collator('ja', { numeric: true });
        assetDisplayList.sort(compareAssets);
        if (exportExcel) {
          const { buildAssetWorkbook } = require('../Utils/assetWorkbook');
          const workbook = buildAssetWorkbook({ assets: assetDisplayList, totalYen, totalByCf, latestInventory });
          const buffer = await workbook.xlsx.writeBuffer();
          const date = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(new Date());
          res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
          res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(`資産管理_${date}.xlsx`)}`);
          res.setHeader('Cache-Control', 'no-store');
          return res.send(buffer);
        }
        const group = await Group.findById(groupId).populate('members', 'username displayname').populate('createdBy', 'username displayname');
        const groupMembers = [...new Map([...(group?.members || []), group?.createdBy].filter(member => member?._id).map(member => [String(member._id), member])).values()];
        groupMembers.sort((a, b) => collator.compare(a.displayname || a.username || '', b.displayname || b.username || ''));
        res.render('assets/display', {
            groupMembers,
            assets: assetDisplayList,
            totalYen,
            totalByCf,
            exchangeRates: rateCache,
            stockPrices,
            asset_cfs, current_assets, fixed_assets, intangible_assets, monetary_units,
            chartData: buildInventoryChartData(inventories),
            latestInventory,
            inventoryCallout: getInventoryCallout(new Date()),
            showRateInfo: Object.keys(rateCache).length > 0 || Object.keys(stockPrices).length > 0
          });
  
        } catch (err) {
          console.error(err);
          res.status(500).send('エラーが発生しました。');
    }
}

router.get('/display', ensureAuthenticated, (req, res) => renderAssetOverview(req, res));
router.get('/export/excel', ensureAuthenticated, (req, res) => renderAssetOverview(req, res, true));

module.exports = router;
