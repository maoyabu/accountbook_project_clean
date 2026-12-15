// 保存済みの API キーで、文字認識と明細化の AI に小さな問い合わせをして、使えるかを確かめる（Web・iOS 共通）
// 戻り値は { status, body }。body.results.ocr / body.results.analysis に { ok, message }
const sharp = require('sharp');
const { loadReceiptAiConfig } = require('./aiSettings');
const { callStructured } = require('./providers');
const { recognizeText } = require('./ocr');

const TEST_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['ok'],
  properties: { ok: { type: 'boolean' } }
};

const testErrorMessage = (err) => {
  if (err?.code === 'invalid_api_key') return 'API キーが使えません。キーが正しいか、利用が有効になっているかを確認してください。';
  if (err?.code === 'quota') return '利用上限に達しています。契約・支払いの状況を確認してください。';
  if (err?.code === 'model_not_found') return 'このモデルは使えません（提供終了または名前の誤り）。一覧から別のモデルを選んで保存し直してください。';
  return `接続できませんでした（${String(err?.message || err).slice(0, 200)}）`;
};

const OCR_MESSAGES = {
  none: '文字認識は使わず、明細化の AI が画像から直接読みます。',
  apple_vision: 'iPhone の中の Apple Vision で読み取ります（接続は不要です）。'
};

const testReceiptAiConnection = async (userId, { platform = 'web', load = loadReceiptAiConfig, call = callStructured, ocr = recognizeText } = {}) => {
  let config;
  try {
    config = await load(userId, { platform });
  } catch (err) {
    config = null;
  }
  if (!config) {
    return { status: 400, body: { success: false, error: 'ai_not_configured', message: '先に明細化の AI と API キーを保存してください。' } };
  }

  const results = {};
  if (OCR_MESSAGES[config.ocr.provider]) {
    results.ocr = { ok: true, message: OCR_MESSAGES[config.ocr.provider] };
  } else {
    try {
      const image = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#ffffff' } }).jpeg().toBuffer();
      await ocr({ provider: config.ocr.provider, apiKey: config.ocr.apiKey, imageBuffer: image, timeoutMs: 10000 });
      results.ocr = { ok: true, message: 'Google Cloud Vision に接続できました。' };
    } catch (err) {
      results.ocr = { ok: false, message: testErrorMessage(err) };
    }
  }

  const models = [...new Set([config.analysis.model, config.analysis.retryModel].filter(Boolean))];
  const messages = [];
  let analysisOk = true;
  for (const model of models) {
    try {
      await call({
        provider: config.analysis.provider,
        apiKey: config.analysis.apiKey,
        model,
        system: '接続確認です。{"ok": true} を返してください。',
        messages: [{ role: 'user', text: '接続確認' }],
        schema: TEST_SCHEMA,
        timeoutMs: 20000
      });
      messages.push(`${model}：接続できました。`);
    } catch (err) {
      analysisOk = false;
      messages.push(`${model}：${testErrorMessage(err)}`);
    }
  }
  results.analysis = { ok: analysisOk, message: messages.join(' ') };
  return { status: 200, body: { success: results.ocr.ok && results.analysis.ok, results } };
};

module.exports = { testReceiptAiConnection, testErrorMessage };
