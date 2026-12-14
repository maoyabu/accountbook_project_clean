// 文字認識（OCR）。利用者が設定した方法で、レシート画像から座標つきの単語を取り出す。
//  - google_vision：Google Cloud Vision（documentTextDetection）を利用者の API キーで呼ぶ
//  - none：文字認識を使わず、明細化の AI に画像だけを読ませる（単語は空で返す）
// 戻り値は Vision と同じ形の textAnnotations（[0] が全文、[1] 以降が単語）

const VISION_ENDPOINT = 'https://vision.googleapis.com/v1/images:annotate';

const OCR_PROVIDERS = {
  google_vision: {
    label: 'Google Cloud Vision',
    keyUrl: 'https://console.cloud.google.com/apis/credentials',
    needsKey: true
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

const recognizeText = async ({ provider, apiKey, imageBuffer, timeoutMs, fetchImpl }) => {
  if (provider === 'none') return [];
  if (provider === 'google_vision') {
    if (!apiKey) throw ocrError('Google Cloud Vision の API キーが設定されていません', 'not_configured');
    return googleVision({ apiKey, imageBuffer, timeoutMs, fetchImpl });
  }
  throw ocrError(`未対応の文字認識です: ${provider}`, 'not_configured');
};

module.exports = { OCR_PROVIDERS, recognizeText };
