// Google Vision の単語（座標つき）から、レシートの「行」を組み立て直す。
// textAnnotations[0].description（全文）は、商品名の列と金額の列が別々に並ぶことがあり、
// 商品と価格の対応が崩れる原因になる。ここでは座標で同じ高さの単語をまとめて 1 行にする。

const centerOf = (vertices = []) => {
  const xs = vertices.map(v => Number(v?.x) || 0);
  const ys = vertices.map(v => Number(v?.y) || 0);
  return {
    x: xs.reduce((a, b) => a + b, 0) / (xs.length || 1),
    y: ys.reduce((a, b) => a + b, 0) / (ys.length || 1)
  };
};

const median = (values) => {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

// 単語の向き（左上→右上）から、画像全体の傾きを推定する
const estimateAngle = (words) => {
  const angles = words
    .map(({ vertices }) => {
      const [a, b] = vertices;
      if (!a || !b) return null;
      const dx = (Number(b.x) || 0) - (Number(a.x) || 0);
      const dy = (Number(b.y) || 0) - (Number(a.y) || 0);
      if (Math.hypot(dx, dy) < 4) return null;
      return Math.atan2(dy, dx);
    })
    .filter(angle => angle !== null);
  return median(angles);
};

const rotate = ({ x, y }, angle) => ({
  x: x * Math.cos(angle) + y * Math.sin(angle),
  y: -x * Math.sin(angle) + y * Math.cos(angle)
});

// textAnnotations（[0] は全文、[1..] は単語）から行を作る
const buildReceiptLines = (textAnnotations = []) => {
  const rawWords = (Array.isArray(textAnnotations) ? textAnnotations.slice(1) : [])
    .map(annotation => ({
      text: String(annotation?.description || '').trim(),
      vertices: annotation?.boundingPoly?.vertices || []
    }))
    .filter(word => word.text && word.vertices.length >= 4);

  if (rawWords.length === 0) {
    const fullText = String(textAnnotations?.[0]?.description || '');
    return fullText.split(/\r?\n/).map(text => text.trim()).filter(Boolean);
  }

  const angle = estimateAngle(rawWords);
  const words = rawWords.map((word) => {
    const corners = word.vertices.map(v => rotate({ x: Number(v.x) || 0, y: Number(v.y) || 0 }, angle));
    const ys = corners.map(c => c.y);
    const xs = corners.map(c => c.x);
    const center = centerOf(corners);
    return {
      text: word.text,
      x: center.x,
      y: center.y,
      left: Math.min(...xs),
      right: Math.max(...xs),
      height: Math.max(1, Math.max(...ys) - Math.min(...ys))
    };
  });

  const lineHeight = median(words.map(w => w.height)) || 10;
  const sorted = [...words].sort((a, b) => a.y - b.y);
  const lines = [];
  sorted.forEach((word) => {
    // 中心の高さが行の高さの半分以内なら同じ行とみなす
    const line = lines.slice(-3)
      .filter(l => Math.abs(l.y - word.y) <= lineHeight * 0.5)
      .sort((a, b) => Math.abs(a.y - word.y) - Math.abs(b.y - word.y))[0];
    if (line) {
      line.words.push(word);
      line.y = line.words.reduce((sum, w) => sum + w.y, 0) / line.words.length;
    } else {
      lines.push({ y: word.y, words: [word] });
    }
  });

  return lines
    .sort((a, b) => a.y - b.y)
    .map((line) => {
      const ordered = line.words.sort((a, b) => a.left - b.left);
      let text = '';
      ordered.forEach((word, index) => {
        if (index === 0) {
          text = word.text;
          return;
        }
        const gap = word.left - ordered[index - 1].right;
        // 離れた列（商品名と金額など）は 2 つ以上の空白で区切って、列の切れ目が分かるようにする
        if (gap > lineHeight * 1.5) text += '   ';
        else if (gap > lineHeight * 0.25) text += ' ';
        text += word.text;
      });
      return text.trim();
    })
    .filter(Boolean);
};

module.exports = { buildReceiptLines };
