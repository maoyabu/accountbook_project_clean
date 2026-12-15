// レシート読み取りの AI を利用者ごとに設定する仕組みのテスト（データベース・外部 AI は使わない）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.AI_KEY_SECRET = process.env.AI_KEY_SECRET || 'test-secret';

const { encryptKey, decryptKey, toView, looksLikeServiceAccount } = require('../Utils/receipt/aiSettings');
const { recognizeText } = require('../Utils/receipt/ocr');
const { callStructured } = require('../Utils/receipt/providers');
const { extractReceipt, reviseReceipt } = require('../Utils/receipt/ai');
const { analyzeReceiptFile } = require('../Utils/receipt/service');

test('aiSettings: API キーは暗号化して保存し、元に戻せる。保存データに平文は残らない', () => {
  const enc = encryptKey('sk-test-1234567890');
  assert.ok(!JSON.stringify(enc).includes('sk-test'));
  assert.equal(decryptKey(enc), 'sk-test-1234567890');
  assert.equal(decryptKey({ ...enc, tag: Buffer.alloc(16).toString('base64') }), '', '改ざんされたら復号しない');
  assert.notDeepEqual(encryptKey('same'), encryptKey('same'), '毎回ちがう IV を使う');
});

test('aiSettings: 明細化の AI とキーがあれば使える。文字認識は Vision のキーがなければ iOS は Apple Vision、Web は直接読み', () => {
  const key = encryptKey('x');
  assert.equal(toView(null).isReady, false, '未設定');
  assert.equal(toView({ analysis: { provider: 'openai' }, ocr: { provider: 'google_vision', apiKey: key } }).isReady, false, '明細化のキーがない');
  const noVisionKey = toView({ analysis: { provider: 'openai', apiKey: key }, ocr: { provider: 'google_vision' } });
  assert.equal(noVisionKey.isReady, true);
  assert.deepEqual(noVisionKey.ocr.effective, { web: 'none', ios: 'apple_vision' });
  const withVision = toView({ analysis: { provider: 'openai', apiKey: key }, ocr: { provider: 'google_vision', apiKey: key } });
  assert.deepEqual(withVision.ocr.effective, { web: 'google_vision', ios: 'google_vision' });
  assert.deepEqual(toView({ analysis: { provider: 'openai', apiKey: key }, ocr: { provider: 'apple_vision' } }).ocr.effective, { web: 'none', ios: 'apple_vision' });
  assert.deepEqual(toView({ analysis: { provider: 'openai', apiKey: key }, ocr: { provider: 'none' } }).ocr.effective, { web: 'none', ios: 'none' });
  const claude = toView({ analysis: { provider: 'claude', apiKey: key }, ocr: { provider: 'none' } });
  assert.equal(claude.analysis.model, 'claude-opus-5-5', 'モデル未指定なら標準のモデル');
  assert.equal(JSON.stringify(claude).includes('"data"'), false, '画面用の値に暗号文も含めない');
});

test('service: AI を設定していない利用者は読み取れない（403）。画像は消す', async () => {
  const filePath = path.join(os.tmpdir(), `receipt-test-${process.pid}.jpg`);
  fs.writeFileSync(filePath, 'dummy');
  let analyzed = false;
  const { status, body } = await analyzeReceiptFile({
    filePath,
    groupId: 'x',
    userId: 'u',
    loadConfig: async () => null,
    analyze: async () => { analyzed = true; }
  });
  assert.equal(status, 403);
  assert.equal(body.error, 'ai_not_configured');
  assert.match(body.message, /設定画面/);
  assert.equal(analyzed, false);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(fs.existsSync(filePath), false);
});

test('ocr: Google Cloud Vision は利用者の API キーで呼び、エラーを分類する', async () => {
  const image = Buffer.from('img');
  let calledUrl = '';
  const words = await recognizeText({
    provider: 'google_vision',
    apiKey: 'AIza-user',
    imageBuffer: image,
    fetchImpl: async (url, init) => {
      calledUrl = url;
      const body = JSON.parse(init.body);
      assert.equal(body.requests[0].features[0].type, 'DOCUMENT_TEXT_DETECTION');
      assert.equal(body.requests[0].image.content, image.toString('base64'));
      return { ok: true, status: 200, json: async () => ({ responses: [{ textAnnotations: [{ description: 'ABC' }] }] }) };
    }
  });
  assert.match(calledUrl, /key=AIza-user/);
  assert.equal(words[0].description, 'ABC');

  const fail = (status, error) => async () => ({ ok: false, status, json: async () => ({ error }) });
  await assert.rejects(
    recognizeText({ provider: 'google_vision', apiKey: 'bad', imageBuffer: image, fetchImpl: fail(400, { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' }) }),
    { code: 'invalid_api_key' }
  );
  await assert.rejects(
    recognizeText({ provider: 'google_vision', apiKey: 'k', imageBuffer: image, fetchImpl: fail(429, { code: 429, message: 'Quota exceeded', status: 'RESOURCE_EXHAUSTED' }) }),
    { code: 'quota' }
  );
  await assert.rejects(recognizeText({ provider: 'google_vision', apiKey: '', imageBuffer: image }), { code: 'not_configured' });
  assert.deepEqual(await recognizeText({ provider: 'none', imageBuffer: image }), [], '使わない設定なら空');
});

test('providers: キーや AI が未設定なら外部に問い合わせない', async () => {
  await assert.rejects(callStructured({ provider: 'openai', apiKey: '', model: 'm', system: '', messages: [], schema: {} }), { code: 'not_configured' });
  await assert.rejects(callStructured({ provider: 'unknown', apiKey: 'k', model: 'm', system: '', messages: [], schema: {} }), { code: 'not_configured' });
});

test('ai: 利用者の設定（AI・キー・モデル）で明細化し、聞き直しは聞き直し用のモデルを使う', async () => {
  const calls = [];
  const call = async (args) => { calls.push(args); return { data: { items: [] }, raw: '{"items":[]}' }; };
  const config = { provider: 'gemini', apiKey: 'user-key', model: 'gemini-3.5-flash-lite', retryModel: 'gemini-3.8-flash' };
  const first = await extractReceipt({ config, lines: ['りんご 100'], categories: [{ name: '食費' }], parsed: { taxes: [] }, imageDataUrl: 'data:image/jpeg;base64,AA==', call });
  assert.equal(first.model, 'gemini:gemini-3.5-flash-lite');
  assert.equal(calls[0].provider, 'gemini');
  assert.equal(calls[0].apiKey, 'user-key');
  assert.equal(calls[0].messages[0].imageDataUrl, 'data:image/jpeg;base64,AA==');
  assert.match(calls[0].messages[0].text, /0: りんご 100/);
  assert.deepEqual(calls[0].schema.properties.total.anyOf, [{ type: 'integer' }, { type: 'null' }]);

  const second = await reviseReceipt({ previous: first, feedback: '差額 10 円', call });
  assert.equal(second.model, 'gemini:gemini-3.8-flash');
  assert.deepEqual(calls[1].messages.map(m => m.role), ['user', 'assistant', 'user']);

  // 文字認識なし：行の代わりに「画像から読む」指示を入れる
  await extractReceipt({ config, lines: [], categories: [{ name: '食費' }], parsed: { taxes: [] }, imageDataUrl: 'data:image/jpeg;base64,AA==', call });
  assert.match(calls[2].messages[0].text, /画像から直接読み取って/);

  await assert.rejects(extractReceipt({ config: null, lines: [], categories: [], parsed: {}, call }), { code: 'not_configured' });
});

test('サーバーの環境変数の AI キーをレシートで使っていない', () => {
  const dir = path.join(__dirname, '../Utils/receipt');
  fs.readdirSync(dir).filter(f => f.endsWith('.js')).forEach((file) => {
    const src = fs.readFileSync(path.join(dir, file), 'utf8');
    assert.doesNotMatch(src, /process\.env\.(OPENAI_API_KEY|RECEIPT_AI_MODEL|GOOGLE_APPLICATION_CREDENTIALS)/, file);
  });
});

test('aiSettings: Vision の欄にサービスアカウントの JSON（Base64 も）を入れたら見分ける', () => {
  const json = JSON.stringify({ type: 'service_account', project_id: 'p', private_key: '-----BEGIN PRIVATE KEY-----\\n' + 'A'.repeat(300), client_email: 'a@p.iam.gserviceaccount.com' });
  assert.equal(looksLikeServiceAccount(json), true);
  assert.equal(looksLikeServiceAccount(Buffer.from(json).toString('base64')), true);
  assert.equal(looksLikeServiceAccount('AIzaSyD-abcdefghijklmnopqrstuvwxyz12345'), false);
});

test('image: AI には文字がある範囲（レシート）だけを切り出して渡す', async () => {
  const sharp = require('sharp');
  const { prepareAiImage, textBounds } = require('../Utils/receipt/image');
  const photo = await sharp({ create: { width: 2000, height: 2000, channels: 3, background: '#996633' } }).jpeg().toBuffer();
  const word = (x, y) => ({ boundingPoly: { vertices: [{ x, y }, { x: x + 20, y }, { x: x + 20, y: y + 20 }, { x, y: y + 20 }] } });
  const annotations = [{ description: '全文' }, word(900, 100), word(1080, 1800)];
  assert.deepEqual(textBounds(annotations), { minX: 900, minY: 100, maxX: 1100, maxY: 1820 });
  const cropped = await sharp(await prepareAiImage(photo, annotations)).metadata();
  assert.ok(cropped.width < 400, `幅 ${cropped.width}`);
  assert.ok(cropped.height > 1700 && cropped.height <= 2000, `高さ ${cropped.height}`);
  const whole = await sharp(await prepareAiImage(photo, [])).metadata();
  assert.equal(whole.width, 1200, '文字の範囲がわからなければ全体を縮小するだけ');
});

test('providers: 時間切れは timeout として分類し、速いモデルへの変更を案内する', () => {
  const { classifyError } = require('../Utils/receipt/providers');
  const { aiFailureMessage } = require('../Utils/receipt/index');
  assert.equal(classifyError(Object.assign(new Error('Request timed out.'), { name: 'APIConnectionTimeoutError' })), 'timeout');
  assert.equal(classifyError({ status: 401, message: 'invalid x-api-key' }), 'invalid_api_key');
  assert.equal(classifyError({ status: 404, message: 'This model models/gemini-2.5-flash is no longer available to new users.' }), 'model_not_found');
  assert.match(aiFailureMessage({ code: 'timeout' }), /速いモデル/);
});

test('ocr: Apple Vision の単語（0〜1 の割合）を、サーバーの画像の大きさに合わせて Vision と同じ形にする', () => {
  const { fromClientWords } = require('../Utils/receipt/ocr');
  const result = fromClientWords([
    { text: 'セサミミックス', x: 0.1, y: 0.2, w: 0.5, h: 0.02 },
    { text: '¥328', x: 0.8, y: 0.2, w: 0.1, h: 0.02 },
    { text: '', x: 0, y: 0, w: 1, h: 1 },
    { text: '幅なし', x: 0.5, y: 0.5, w: 0, h: 0.1 }
  ], { width: 1000, height: 3000 });
  assert.equal(result.length, 3, '全文＋有効な 2 語');
  assert.equal(result[0].description, 'セサミミックス\n¥328');
  assert.deepEqual(result[1].boundingPoly.vertices, [{ x: 100, y: 600 }, { x: 600, y: 600 }, { x: 600, y: 660 }, { x: 100, y: 660 }]);
  assert.deepEqual(fromClientWords('壊れた', { width: 10, height: 10 }), []);
});

test('service: iOS は Apple Vision の単語を使い、サーバーでは文字認識しない', async () => {
  const sharp = require('sharp');
  const filePath = path.join(os.tmpdir(), `receipt-ios-${process.pid}.jpg`);
  fs.writeFileSync(filePath, await sharp({ create: { width: 400, height: 1200, channels: 3, background: '#ffffff' } }).jpeg().toBuffer());
  let ocrCalled = false;
  let received;
  let platform;
  const { status, body } = await analyzeReceiptFile({
    filePath,
    groupId: 'not-an-id',
    userId: 'u',
    source: 'api',
    clientOcrWords: [{ text: 'りんご', x: 0.1, y: 0.1, w: 0.3, h: 0.02 }, { text: '¥100', x: 0.7, y: 0.1, w: 0.2, h: 0.02 }],
    loadConfig: async (userId, options) => {
      platform = options.platform;
      return { ocr: { provider: 'apple_vision', apiKey: '' }, analysis: { provider: 'gemini', apiKey: 'k', model: 'm' } };
    },
    ocr: async () => { ocrCalled = true; return []; },
    loadCategories: async () => [{ name: '食費' }],
    loadHistory: async () => new Map(),
    loadDictionary: async () => [],
    analyze: async (args) => {
      received = args;
      return { items: [], warnings: [], lines: [], attempts: [{ model: 'gemini:m' }], total: 100 };
    }
  });
  assert.equal(platform, 'ios');
  assert.equal(ocrCalled, false);
  assert.equal(status, 200);
  assert.equal(body.success, true);
  assert.equal(received.textAnnotations[0].description, 'りんご\n¥100');
  assert.equal(received.aiConfig.provider, 'gemini');
});

test('aiConnectionTest: Apple Vision は接続不要。明細化は保存したモデルごとに確かめる', async () => {
  const { testReceiptAiConnection } = require('../Utils/receipt/aiConnectionTest');
  const models = [];
  const { status, body } = await testReceiptAiConnection('u', {
    platform: 'ios',
    load: async () => ({ ocr: { provider: 'apple_vision' }, analysis: { provider: 'gemini', apiKey: 'k', model: 'a', retryModel: 'b' } }),
    call: async ({ model }) => { models.push(model); if (model === 'b') throw Object.assign(new Error('gone'), { code: 'model_not_found' }); return { data: { ok: true } }; }
  });
  assert.equal(status, 200);
  assert.equal(body.results.ocr.ok, true);
  assert.match(body.results.ocr.message, /Apple Vision/);
  assert.deepEqual(models, ['a', 'b']);
  assert.equal(body.success, false);
  assert.match(body.results.analysis.message, /b：このモデルは使えません/);
  const none = await testReceiptAiConnection('u', { load: async () => null });
  assert.equal(none.status, 400);
});

test('API: AI 設定のルートが登録されている', () => {
  const router = require('../routes/api/apiFinance');
  const routes = router.stack.filter(l => l.route).map(l => `${Object.keys(l.route.methods)[0].toUpperCase()} ${l.route.path}`);
  ['GET /receipt/ai-settings', 'PUT /receipt/ai-settings', 'DELETE /receipt/ai-settings', 'POST /receipt/ai-settings/test'].forEach(r => assert.ok(routes.includes(r), r));
});
