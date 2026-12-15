// レシート読み取りに使う AI の設定（利用者ごと）を読み書きする。
//  - API キーは AES-256-GCM で暗号化して保存する。暗号化の鍵は環境変数 AI_KEY_SECRET（なければ SECURE_NOTE_SECRET）
//  - 設定は Web と iOS アプリで共通（同じ利用者なら同じ設定を使う）
//  - 明細化の AI とキーがそろっていないと、レシート読み取りは使えない
//  - 文字認識は、Google Cloud Vision のキーがあればそれを使う。なければ iOS は端末内の Apple Vision、
//    Web は文字認識なし（明細化の AI が画像から直接読む）になる（resolveOcrProvider）
const crypto = require('crypto');
const mongoose = require('mongoose');
const ReceiptAiSetting = require('../../models/receipt_ai_setting');
const { ANALYSIS_PROVIDERS } = require('./providers');
const { OCR_PROVIDERS } = require('./ocr');

const MODEL_NAME_PATTERN = /^[A-Za-z0-9._:\-/]{1,80}$/;

const secretKey = () => {
  const secret = String(process.env.AI_KEY_SECRET || process.env.SECURE_NOTE_SECRET || '').trim();
  if (!secret) {
    throw Object.assign(new Error('API キーを暗号化する鍵（AI_KEY_SECRET）がサーバーに設定されていません'), { code: 'no_secret' });
  }
  return crypto.createHash('sha256').update(`receipt-ai:${secret}`).digest();
};

const encryptKey = (plain) => {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', secretKey(), iv);
  const data = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
};

const decryptKey = (enc) => {
  if (!enc?.data || !enc?.iv || !enc?.tag) return '';
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', secretKey(), Buffer.from(enc.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(enc.tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(enc.data, 'base64')), decipher.final()]).toString('utf8');
  } catch (err) {
    console.error('レシートAIのAPIキーを復号できませんでした:', err.message);
    return '';
  }
};

const keyHintOf = (key) => {
  const text = String(key || '');
  return text.length >= 8 ? `…${text.slice(-4)}` : '設定済み';
};

const cleanModel = (value, fallback) => {
  const text = String(value || '').trim();
  return MODEL_NAME_PATTERN.test(text) ? text : fallback;
};

// サービスアカウントの JSON（そのまま、または Base64）を API キー欄に入れたかどうか
const looksLikeServiceAccount = (value) => {
  const text = String(value || '').trim();
  if (text.startsWith('{')) return true;
  if (text.length < 200) return false;
  try {
    return /"(type|private_key|client_email)"/.test(Buffer.from(text, 'base64').toString('utf8'));
  } catch (err) {
    return false;
  }
};

// 実際に使う文字認識。platform は 'web' か 'ios'
const resolveOcrProvider = (provider, hasKey, platform = 'web') => {
  if (provider === 'google_vision' && hasKey) return 'google_vision';
  if (provider === 'none') return 'none';
  return platform === 'ios' ? 'apple_vision' : 'none';
};

// 画面に出す設定（キーそのものは返さない）
const toView = (doc) => {
  const analysisProvider = doc?.analysis?.provider || '';
  const providerInfo = ANALYSIS_PROVIDERS[analysisProvider];
  const ocrProvider = doc?.ocr?.provider || 'google_vision';
  const hasAnalysisKey = Boolean(doc?.analysis?.apiKey?.data);
  const hasOcrKey = Boolean(doc?.ocr?.apiKey?.data);
  return {
    ocr: {
      provider: ocrProvider,
      hasKey: hasOcrKey,
      keyHint: hasOcrKey ? (doc.ocr.keyHint || '設定済み') : '',
      effective: {
        web: resolveOcrProvider(ocrProvider, hasOcrKey, 'web'),
        ios: resolveOcrProvider(ocrProvider, hasOcrKey, 'ios')
      }
    },
    analysis: {
      provider: analysisProvider,
      hasKey: hasAnalysisKey,
      keyHint: hasAnalysisKey ? (doc.analysis.keyHint || '設定済み') : '',
      model: doc?.analysis?.model || providerInfo?.defaultModel || '',
      retryModel: doc?.analysis?.retryModel || providerInfo?.defaultRetryModel || ''
    },
    isReady: Boolean(providerInfo && hasAnalysisKey)
  };
};

const findSettingDoc = async (userId) => {
  if (!userId || !mongoose.Types.ObjectId.isValid(String(userId))) return null;
  return ReceiptAiSetting.findOne({ user: userId }).lean();
};

const getReceiptAiView = async (userId) => toView(await findSettingDoc(userId));

// 読み取りに使う設定（復号したキーを含む）。使えない場合は null
const loadReceiptAiConfig = async (userId, { platform = 'web' } = {}) => {
  const doc = await findSettingDoc(userId);
  const view = toView(doc);
  if (!view.isReady) return null;
  const analysisKey = decryptKey(doc.analysis.apiKey);
  if (!analysisKey) return null;
  let ocrProvider = view.ocr.effective[platform === 'ios' ? 'ios' : 'web'];
  const ocrKey = ocrProvider === 'google_vision' ? decryptKey(doc.ocr.apiKey) : '';
  // キーを復号できなかったときも、Vision なしで読み取る
  if (ocrProvider === 'google_vision' && !ocrKey) ocrProvider = resolveOcrProvider('apple_vision', false, platform);
  return {
    ocr: { provider: ocrProvider, apiKey: ocrKey },
    analysis: {
      provider: view.analysis.provider,
      apiKey: analysisKey,
      model: view.analysis.model,
      retryModel: view.analysis.retryModel
    }
  };
};

// 設定画面のフォームを保存する。キー欄が空なら、以前のキーをそのまま使う（同じ提供元のときだけ）
const saveReceiptAiSetting = async (userId, input = {}) => {
  const ocrProvider = OCR_PROVIDERS[input.ocrProvider] ? input.ocrProvider : null;
  const analysisProvider = ANALYSIS_PROVIDERS[input.analysisProvider] ? input.analysisProvider : null;
  if (!ocrProvider) return { ok: false, message: '文字認識の方法を選んでください' };
  if (!analysisProvider) return { ok: false, message: '明細化に使う AI を選んでください' };

  const ocrKeyInput = String(input.ocrApiKey || '').trim();
  if (ocrProvider === 'google_vision' && ocrKeyInput && looksLikeServiceAccount(ocrKeyInput)) {
    return { ok: false, message: '入力されたのはサービスアカウントの認証情報（JSON）です。Google Cloud コンソールの「認証情報」で作成した、AIza で始まる API キーを入力してください。' };
  }

  const current = await findSettingDoc(userId);
  const update = {
    'ocr.provider': ocrProvider,
    'analysis.provider': analysisProvider,
    'analysis.model': cleanModel(input.analysisModel, ANALYSIS_PROVIDERS[analysisProvider].defaultModel),
    'analysis.retryModel': cleanModel(input.retryModel, ANALYSIS_PROVIDERS[analysisProvider].defaultRetryModel)
  };
  const unset = {};

  const analysisKey = String(input.analysisApiKey || '').trim();
  if (analysisKey) {
    update['analysis.apiKey'] = encryptKey(analysisKey);
    update['analysis.keyHint'] = keyHintOf(analysisKey);
  } else if (current?.analysis?.provider && current.analysis.provider !== analysisProvider) {
    // 提供元を変えたのに新しいキーがない：前のキーは別の会社のものなので消す
    unset['analysis.apiKey'] = '';
    unset['analysis.keyHint'] = '';
  }

  const ocrKey = String(input.ocrApiKey || '').trim();
  if (ocrProvider !== 'google_vision') {
    unset['ocr.apiKey'] = '';
    unset['ocr.keyHint'] = '';
  } else if (ocrKey) {
    update['ocr.apiKey'] = encryptKey(ocrKey);
    update['ocr.keyHint'] = keyHintOf(ocrKey);
  }

  const saved = await ReceiptAiSetting.findOneAndUpdate(
    { user: userId },
    { $set: update, ...(Object.keys(unset).length ? { $unset: unset } : {}) },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  ).lean();
  const view = toView(saved);
  return { ok: true, view };
};

const deleteReceiptAiSetting = async (userId) => {
  await ReceiptAiSetting.deleteOne({ user: userId });
};

module.exports = {
  getReceiptAiView,
  loadReceiptAiConfig,
  saveReceiptAiSetting,
  deleteReceiptAiSetting,
  encryptKey,
  decryptKey,
  toView,
  looksLikeServiceAccount,
  resolveOcrProvider
};
