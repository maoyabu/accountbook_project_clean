// 文字認識（OCR）。利用者が設定した方法で、レシート画像から座標つきの単語を取り出す。
//  - google_vision：Google Cloud Vision（documentTextDetection）を利用者の API キーで呼ぶ
//  - apple_vision：iOS アプリが端末内の Apple Vision で読み取り、単語（正規化した座標つき）を送ってくる。
//    サーバーでは読み取らず、fromClientWords で Vision と同じ形に直す。Web では使えない（文字認識なしになる）
//  - none：文字認識を使わず、明細化の AI に画像だけを読ませる（単語は空で返す）
// 戻り値は Vision と同じ形の textAnnotations（[0] が全文、[1] 以降が単語）

const VISION_ENDPOINT = 'https://vision.googleapis.com/v1/images:annotate';

const OCR_PROVIDERS = {
  google_vision: {
    label: 'Google Cloud Vision',
    keyUrl: 'https://console.cloud.google.com/apis/credentials',
    needsKey: true
  },
  apple_vision: {
    label: 'Apple Vision（iPhone の中で読み取る。無料）',
    needsKey: false,
    iosOnly: true
  },
  none: {
    label: '使わない（明細化の AI が画像から直接読む）',
    needsKey: false
  }
};

const ocrError = (message, code, cause) => Object.assign(new Error(message), { code, cause });

const googleVision = async ({ apiKey, imageBuffer, timeoutMs = 15000, fetchImpl = fetch }) => {
  let res;
  try {
    res = await fetchImpl(`${VISION_ENDPOINT}?key=${encodeURIComponent(apiKey)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requests: [{
          image: { content: imageBuffer.toString('base64') },
          features: [{ type: 'DOCUMENT_TEXT_DETECTION' }],
          imageContext: { languageHints: ['ja', 'en'] }
        }]
      }),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (err) {
    throw ocrError('文字認識（Google Cloud Vision）に接続できませんでした', 'provider_error', err);
  }
  const body = await res.json().catch(() => ({}));
  const apiError = body?.error || body?.responses?.[0]?.error;
  if (!res.ok || apiError) {
    const status = Number(apiError?.code || res.status);
    const reason = String(apiError?.status || '');
    const code = status === 429 || reason === 'RESOURCE_EXHAUSTED'
      ? 'quota'
      : ([400, 401, 403].includes(status) && /API key|API_KEY|PERMISSION|disabled|billing/i.test(`${apiError?.message} ${reason}`) ? 'invalid_api_key' : 'provider_error');
    throw ocrError(`Google Cloud Vision のエラー: ${apiError?.message || res.status}`, code);
  }
  return body?.responses?.[0]?.textAnnotations || [];
};

const MAX_CLIENT_WORDS = 3000;

// iOS（Apple Vision）が送ってきた単語を、Vision の textAnnotations と同じ形に直す。
// words：[{ text, x, y, w, h }]（左上原点、画像の幅・高さに対する 0〜1 の割合。向きは補正済みの画像基準）
// width・height：サーバーで整えた画像の大きさ（座標をこの画像に合わせる）
const fromClientWords = (words, { width, height }) => {
  if (!Array.isArray(words) || !width || !height) return [];
  const clamp = (v) => Math.min(1, Math.max(0, Number(v) || 0));
  const annotations = words.slice(0, MAX_CLIENT_WORDS)
    .map((word) => {
      const text = String(word?.text || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 200);
      if (!text) return null;
      const x1 = clamp(word.x) * width;
      const y1 = clamp(word.y) * height;
      const x2 = clamp(Number(word.x) + Number(word.w)) * width;
      const y2 = clamp(Number(word.y) + Number(word.h)) * height;
      if (!(x2 > x1) || !(y2 > y1)) return null;
      const r = (n) => Math.round(n);
      return {
        description: text,
        boundingPoly: { vertices: [{ x: r(x1), y: r(y1) }, { x: r(x2), y: r(y1) }, { x: r(x2), y: r(y2) }, { x: r(x1), y: r(y2) }] }
      };
    })
    .filter(Boolean);
  if (annotations.length === 0) return [];
  return [{ description: annotations.map(a => a.description).join('\n') }, ...annotations];
};

const recognizeText = async ({ provider, apiKey, imageBuffer, timeoutMs, fetchImpl }) => {
  if (provider === 'none' || provider === 'apple_vision') return [];
  if (provider === 'google_vision') {
    if (!apiKey) throw ocrError('Google Cloud Vision の API キーが設定されていません', 'not_configured');
    return googleVision({ apiKey, imageBuffer, timeoutMs, fetchImpl });
  }
  throw ocrError(`未対応の文字認識です: ${provider}`, 'not_configured');
};

module.exports = { OCR_PROVIDERS, recognizeText, fromClientWords };
