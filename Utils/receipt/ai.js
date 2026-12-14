// レシートの行（＋画像）から、OpenAI で明細を構造化して取り出す。
// 返り値の形は JSON Schema（strict）で固定し、予算項目は渡した一覧からしか選べないようにする。

const { OpenAI } = require('openai');

const DEFAULT_MODEL = 'gpt-4o-mini';
const DEFAULT_RETRY_MODEL = 'gpt-4o';

let client;
const getClient = () => {
  if (client) return client;
  if (!process.env.OPENAI_API_KEY) return null;
  client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY, maxRetries: 0 });
  return client;
};

const taxListSchema = {
  type: 'array',
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['rate', 'amount'],
    properties: {
      rate: { type: 'integer', enum: [0, 8, 10], description: '税率。分からなければ 0' },
      amount: { type: 'integer', description: '税額（円）' }
    }
  }
};

const buildSchema = (categoryNames = []) => ({
  type: 'object',
  additionalProperties: false,
  required: ['store_name', 'date', 'tax_mode', 'items', 'receipt_discounts', 'subtotal', 'external_taxes', 'internal_taxes', 'total', 'warnings'],
  properties: {
    store_name: { type: 'string', description: '店名（チェーン名＋店舗名）。分からなければ空文字' },
    date: { type: 'string', description: '購入日 YYYY-MM-DD。和暦は西暦に直す（令和N年＝2018＋N年、例：R8年＝2026年）。分からなければ空文字' },
    tax_mode: { type: 'string', enum: ['external', 'internal', 'mixed', 'unknown'], description: 'external=外税（本体価格表示）, internal=内税（税込表示）' },
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['line_no', 'name', 'quantity', 'unit_price', 'amount', 'discount', 'tax_rate', 'category', 'confidence', 'note'],
        properties: {
          line_no: { type: 'integer', description: '商品名が書かれている行番号' },
          name: { type: 'string', description: '商品名（レシートの表記を読みやすく直したもの）' },
          quantity: { type: 'number', description: '数量。書かれていなければ 1' },
          unit_price: { type: 'integer', description: '単価（円）' },
          amount: { type: 'integer', description: 'この商品の行金額（値引き前、レシートに印字された金額）' },
          discount: { type: 'integer', description: 'この商品にかかった値引き額（正の数）。なければ 0' },
          tax_rate: { type: 'integer', enum: [0, 8, 10], description: '8=軽減税率（※・*・軽 などの印）, 10=標準税率, 0=不明' },
          category: categoryNames.length > 0
            ? { type: 'string', enum: categoryNames, description: '予算項目（一覧から1つ）' }
            : { type: 'string', description: '予算項目' },
          confidence: { type: 'number', description: '0〜1。商品名と金額の対応が確かなほど高い' },
          note: { type: 'string', description: '迷った点。なければ空文字' }
        }
      }
    },
    receipt_discounts: {
      type: 'array',
      description: '特定の商品に結びつかない値引き（小計値引き・クーポンなど）',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['line_no', 'name', 'amount'],
        properties: {
          line_no: { type: 'integer' },
          name: { type: 'string' },
          amount: { type: 'integer', description: '値引き額（正の数）' }
        }
      }
    },
    subtotal: { type: ['integer', 'null'], description: '小計' },
    external_taxes: { ...taxListSchema, description: '外税（合計に上乗せされる税）を税率ごとに' },
    internal_taxes: { ...taxListSchema, description: '内税（金額に含まれている税）を税率ごとに' },
    total: { type: ['integer', 'null'], description: '合計（お支払い前の金額。お預り・お釣りではない）' },
    warnings: { type: 'array', items: { type: 'string' }, description: '読み取りで迷った点' }
  }
});

const SYSTEM_PROMPT = `あなたは日本のレシートを家計簿の明細に変換する担当者です。
入力は、OCR の単語を座標で並べ直したレシートの行です（先頭が行番号。3つ以上の空白は列の切れ目）。画像が付いている場合は、画像を正として行の読み違いを直してください。

# 明細（items）
- 購入した商品 1 つにつき 1 件。上から順に、レシートに印字された商品をすべて含めます。同じ商品が複数行あれば、それぞれ別の明細です。
- line_no は商品名が書かれた行の番号です。
- 数量の書き方の例：「2個 X 単98」「@98 x 2」「2点 @98」「98円×2」「(2コ)」。数量の行が商品名の次の行にあっても、同じ商品の数量です。amount は数量×単価として印字された行金額です。
- 値引き（「値引」「割引」「クーポン」「-50」「△50」「▲50」など）は、直前の商品の discount に正の数で入れ、独立した明細にはしません。どの商品にも結びつかない値引き（小計値引きなど）は receipt_discounts に入れます。
- 小計・合計・税・対象額・お預り・お釣り・ポイント・支払方法・点数・店舗情報の行は明細に入れません。
- 金額の桁を勝手に変えないでください。読めない文字は推測せず、confidence を下げて note に理由を書きます。

# 税
- 商品名や金額の横の「※」「*」「軽」「★」などの印は軽減税率 8% です。印の意味はレシート下部の説明（例：「※は軽減税率対象」）に従います。
- 「外税」「税抜」「本体価格」の表示や、小計に消費税を足して合計になる形は外税です。外税額は external_taxes に税率ごとに入れます。
- 「内税」「税込」「(内消費税等)」は内税です。内税額は internal_taxes に入れ、合計には上乗せしません。
- total は「合計」の金額です（ポイント払いや電子マネー払いの前の金額）。

# 予算項目（category）
- 各商品に、提示された予算項目の一覧から最も合うものを 1 つ選びます。説明を参考にしてください。`;

const formatCategories = (categories = []) => categories
  .map(c => `- ${c.name}${c.group ? `（${c.group}）` : ''}${c.description ? `：${c.description}` : ''}`)
  .join('\n');

const formatHints = (parsed) => {
  if (!parsed) return '';
  const hints = [];
  if (parsed.total) hints.push(`合計らしき行: ${parsed.total.lineNo} 行目 ${parsed.total.value}円`);
  if (parsed.subtotal) hints.push(`小計らしき行: ${parsed.subtotal.lineNo} 行目 ${parsed.subtotal.value}円`);
  parsed.taxes.forEach(t => hints.push(`税の行: ${t.lineNo} 行目 ${t.kind === 'internal' ? '内税' : '外税'}${t.rate ? ` ${t.rate}%` : ''} ${t.amount}円`));
  return hints.length ? `\n\n# プログラムで読み取った手がかり（参考。画像と食い違う場合は画像を優先）\n${hints.join('\n')}` : '';
};

const buildUserContent = ({ lines, categories, parsed, imageDataUrl }) => {
  const numbered = lines.map((line, index) => `${index}: ${line}`).join('\n');
  const text = `# 予算項目の一覧\n${formatCategories(categories)}\n\n# レシートの行\n${numbered}${formatHints(parsed)}`;
  if (!imageDataUrl) return text;
  return [
    { type: 'text', text },
    { type: 'image_url', image_url: { url: imageDataUrl, detail: 'high' } }
  ];
};

const callModel = async ({ messages, schema, model, timeoutMs }) => {
  const openai = getClient();
  if (!openai) throw Object.assign(new Error('OPENAI_API_KEY が設定されていません'), { code: 'no_api_key' });
  const response = await openai.chat.completions.create({
    model,
    temperature: 0,
    messages,
    response_format: {
      type: 'json_schema',
      json_schema: { name: 'receipt', strict: true, schema }
    }
  }, { timeout: timeoutMs });
  const message = response.choices?.[0]?.message;
  if (message?.refusal) throw new Error(`AI が回答を拒否しました: ${message.refusal}`);
  return { data: JSON.parse(message?.content || '{}'), raw: message?.content || '' };
};

// 1 回目の読み取り。messages を返すので、検算が合わないときに続けて聞き直せる
const extractReceipt = async ({ lines, categories, parsed, imageDataUrl, timeoutMs = 20000 }) => {
  const schema = buildSchema(categories.map(c => c.name));
  const messages = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: buildUserContent({ lines, categories, parsed, imageDataUrl }) }
  ];
  const model = process.env.RECEIPT_AI_MODEL || DEFAULT_MODEL;
  const { data, raw } = await callModel({ messages, schema, model, timeoutMs });
  return { data, model, messages: [...messages, { role: 'assistant', content: raw }], schema };
};

// 検算が合わなかったときに、差額を伝えて見直してもらう
const reviseReceipt = async ({ previous, feedback, timeoutMs = 15000 }) => {
  const model = process.env.RECEIPT_AI_RETRY_MODEL || DEFAULT_RETRY_MODEL;
  const messages = [...previous.messages, { role: 'user', content: feedback }];
  const { data } = await callModel({ messages, schema: previous.schema, model, timeoutMs });
  return { data, model };
};

module.exports = { extractReceipt, reviseReceipt, buildSchema, SYSTEM_PROMPT };
