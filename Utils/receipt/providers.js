// 明細化・聞き直しに使う AI（OpenAI / Gemini / Claude）を同じ形で呼び出す。
// API キーは利用者が設定画面で登録したものを毎回渡す（サーバーの環境変数のキーは使わない）。
//
// messages は次の共通形式：
//   [{ role: 'user' | 'assistant', text: '...', imageDataUrl?: 'data:image/jpeg;base64,...' }]
// 戻り値は { data: 解析した JSON, raw: AI が返した JSON 文字列 }

const { OpenAI } = require('openai');
const { Anthropic } = require('@anthropic-ai/sdk');
const { GoogleGenAI } = require('@google/genai');

// 設定画面で選べるモデル（一覧にないモデル名も入力できる）
const ANALYSIS_PROVIDERS = {
  openai: {
    label: 'OpenAI',
    keyUrl: 'https://platform.openai.com/api-keys',
    models: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini', 'gpt-4.1'],
    defaultModel: 'gpt-4o-mini',
    defaultRetryModel: 'gpt-4o'
  },
  gemini: {
    label: 'Gemini（Google）',
    keyUrl: 'https://aistudio.google.com/apikey',
    models: ['gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-3.6-flash'],
    defaultModel: 'gemini-3.5-flash-lite',
    defaultRetryModel: 'gemini-3.8-flash'
  },
  claude: {
    label: 'Claude（Anthropic）',
    keyUrl: 'https://platform.claude.com/settings/keys',
    models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
    defaultModel: 'claude-opus-5-5',
    defaultRetryModel: 'claude-opus-5-5'
  }
};

const splitDataUrl = (dataUrl) => {
  const match = /^data:([^;]+);base64,(.*)$/s.exec(String(dataUrl || ''));
  return match ? { mimeType: match[1], data: match[2] } : null;
};

const providerError = (message, code, cause) => Object.assign(new Error(message), { code, cause });

// 認証エラー・上限エラーを共通のコードにそろえる（画面に出す文言を選ぶため）
const classifyError = (err) => {
  const status = Number(err?.status ?? err?.code ?? err?.response?.status) || 0;
  const text = String(err?.message || '');
  if (/timeout/i.test(String(err?.name || '')) || /timed out|timeout|aborted/i.test(text)) return 'timeout';
  if (status === 404 || /not found|no longer available|does not exist|model_not_found/i.test(text)) return 'model_not_found';
  if (status === 429 || /insufficient_quota|quota|rate limit|resource_exhausted/i.test(text)) return 'quota';
  if (status === 401 || status === 403 || /api key|api_key|unauthori[sz]ed|permission/i.test(text)) return 'invalid_api_key';
  return 'provider_error';
};

const wrap = async (fn) => {
  try {
    return await fn();
  } catch (err) {
    if (err?.code && ['invalid_api_key', 'quota', 'provider_error', 'refusal', 'timeout', 'model_not_found'].includes(err.code)) throw err;
    throw providerError(err?.message || 'AI の呼び出しに失敗しました', classifyError(err), err);
  }
};

const parseJson = (raw) => {
  try {
    return JSON.parse(raw || '{}');
  } catch (err) {
    throw providerError('AI の回答を JSON として読めませんでした', 'provider_error', err);
  }
};

// ---- OpenAI ----
const callOpenAI = async ({ apiKey, model, system, messages, schema, timeoutMs }) => {
  const client = new OpenAI({ apiKey, maxRetries: 0 });
  const toContent = (m) => {
    if (!m.imageDataUrl) return m.text;
    return [
      { type: 'text', text: m.text },
      { type: 'image_url', image_url: { url: m.imageDataUrl, detail: 'high' } }
    ];
  };
  const response = await client.chat.completions.create({
    model,
    temperature: 0,
    messages: [{ role: 'system', content: system }, ...messages.map(m => ({ role: m.role, content: toContent(m) }))],
    response_format: { type: 'json_schema', json_schema: { name: 'receipt', strict: true, schema } }
  }, { timeout: timeoutMs });
  const message = response.choices?.[0]?.message;
  if (message?.refusal) throw providerError(`AI が回答を拒否しました: ${message.refusal}`, 'refusal');
  const raw = message?.content || '';
  return { data: parseJson(raw), raw };
};

// ---- Gemini ----
const callGemini = async ({ apiKey, model, system, messages, schema, timeoutMs }) => {
  const client = new GoogleGenAI({ apiKey, apiVersion: 'v1beta' });
  const contents = messages.map((m) => {
    const parts = [{ text: m.text }];
    const image = splitDataUrl(m.imageDataUrl);
    if (image) parts.push({ inlineData: { mimeType: image.mimeType, data: image.data } });
    return { role: m.role === 'assistant' ? 'model' : 'user', parts };
  });
  const response = await client.models.generateContent({
    model,
    contents,
    config: {
      systemInstruction: system,
      temperature: 0,
      responseMimeType: 'application/json',
      responseJsonSchema: schema,
      httpOptions: { timeout: timeoutMs }
    }
  });
  const raw = response.text || '';
  if (!raw) {
    const reason = response.promptFeedback?.blockReason || response.candidates?.[0]?.finishReason || '';
    throw providerError(`AI から回答がありませんでした${reason ? `（${reason}）` : ''}`, reason ? 'refusal' : 'provider_error');
  }
  return { data: parseJson(raw), raw };
};

// ---- Claude ----
// Opus 5.5 / Sonnet 5.5 は、安全上の理由で回答を断ったときに別のモデルで続ける（fallbacks）。
const CLAUDE_FALLBACK_MODELS = new Set(['claude-opus-5-5', 'claude-sonnet-5-5']);

const callClaude = async ({ apiKey, model, system, messages, schema, timeoutMs }) => {
  const client = new Anthropic({ apiKey, maxRetries: 0 });
  const toContent = (m) => {
    const image = m.role === 'user' ? splitDataUrl(m.imageDataUrl) : null;
    if (!image) return m.text;
    return [
      { type: 'image', source: { type: 'base64', media_type: image.mimeType, data: image.data } },
      { type: 'text', text: m.text }
    ];
  };
  const params = {
    model,
    max_tokens: 16000,
    system,
    messages: messages.map(m => ({ role: m.role, content: toContent(m) })),
    // Heroku は 30 秒で接続が切れるため、考える量を抑えて応答を速くする
    output_config: { effort: 'low', format: { type: 'json_schema', schema } }
  };
  const response = CLAUDE_FALLBACK_MODELS.has(model)
    ? await client.beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }, { timeout: timeoutMs })
    : await client.messages.create(params, { timeout: timeoutMs });
  if (response.stop_reason === 'refusal') {
    throw providerError(`AI が回答を拒否しました${response.stop_details?.explanation ? `: ${response.stop_details.explanation}` : ''}`, 'refusal');
  }
  if (response.stop_reason === 'max_tokens') {
    throw providerError('AI の回答が長すぎて途中で切れました', 'provider_error');
  }
  const raw = response.content.filter(b => b.type === 'text').map(b => b.text).join('');
  return { data: parseJson(raw), raw };
};

const CALLERS = { openai: callOpenAI, gemini: callGemini, claude: callClaude };

const callStructured = async ({ provider, apiKey, model, system, messages, schema, timeoutMs = 20000 }) => {
  const caller = CALLERS[provider];
  if (!caller) throw providerError(`未対応の AI です: ${provider}`, 'not_configured');
  if (!apiKey) throw providerError('AI の API キーが設定されていません', 'not_configured');
  return wrap(() => caller({ apiKey, model, system, messages, schema, timeoutMs }));
};

module.exports = { ANALYSIS_PROVIDERS, callStructured, classifyError, splitDataUrl };
