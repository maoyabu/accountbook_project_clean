// レシート画像を OCR 向けに整える。
//  - スマホ写真の向き（EXIF）を反映する
//  - 縦長のレシートでも文字が潰れないよう、幅を基準に縮小する（以前は長辺 1200px で、幅が 400px 程度になっていた）
//  - AI に渡す画像は、文字認識で見つかった文字の範囲（＝レシート）だけを切り出して小さくする（机などの余白を除く）
const fs = require('fs').promises;
const sharp = require('sharp');
const heicConvert = require('heic-convert');

const MAX_WIDTH = 2400;
const MAX_HEIGHT = 6000;

const prepareReceiptImage = async (filePath) => {
  let input = await fs.readFile(filePath);
  const { format } = await sharp(input).metadata().catch(() => ({ format: '' }));
  if (format === 'heif' || format === 'heic' || /\.hei[cf]$/i.test(filePath)) {
    input = Buffer.from(await heicConvert({ buffer: input, format: 'JPEG', quality: 0.92 }));
  }
  return sharp(input)
    .rotate()
    .resize({ width: MAX_WIDTH, height: MAX_HEIGHT, fit: 'inside', withoutEnlargement: true })
    .normalise()
    .jpeg({ quality: 88, mozjpeg: true })
    .toBuffer();
};

// AI に渡す画像の大きさ。各社とも、これより大きい画像は内部で縮小される
const AI_MAX_WIDTH = 1200;
const AI_MAX_HEIGHT = 3000;
const CROP_MARGIN = 0.04;

// 文字認識の単語の座標から、文字がある範囲（x/y の最小・最大）を求める
const textBounds = (textAnnotations = []) => {
  const words = textAnnotations.length > 1 ? textAnnotations.slice(1) : textAnnotations;
  let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
  words.forEach((word) => {
    (word?.boundingPoly?.vertices || []).forEach((v) => {
      const x = Number(v?.x) || 0;
      const y = Number(v?.y) || 0;
      minX = Math.min(minX, x); minY = Math.min(minY, y);
      maxX = Math.max(maxX, x); maxY = Math.max(maxY, y);
    });
  });
  return Number.isFinite(minX) && maxX > minX && maxY > minY ? { minX, minY, maxX, maxY } : null;
};

const prepareAiImage = async (imageBuffer, textAnnotations = []) => {
  let pipeline = sharp(imageBuffer);
  const bounds = textBounds(textAnnotations);
  if (bounds) {
    const { width, height } = await sharp(imageBuffer).metadata();
    const marginX = Math.round((bounds.maxX - bounds.minX) * CROP_MARGIN) + 8;
    const marginY = Math.round((bounds.maxY - bounds.minY) * CROP_MARGIN) + 8;
    const left = Math.max(0, Math.floor(bounds.minX - marginX));
    const top = Math.max(0, Math.floor(bounds.minY - marginY));
    const right = Math.min(width, Math.ceil(bounds.maxX + marginX));
    const bottom = Math.min(height, Math.ceil(bounds.maxY + marginY));
    // 文字の範囲が画像のほとんどを占めるなら切り出さない
    if (right - left > 32 && bottom - top > 32 && (right - left) * (bottom - top) < width * height * 0.9) {
      pipeline = pipeline.extract({ left, top, width: right - left, height: bottom - top });
    }
  }
  return pipeline
    .resize({ width: AI_MAX_WIDTH, height: AI_MAX_HEIGHT, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 85, mozjpeg: true })
    .toBuffer();
};

module.exports = { prepareReceiptImage, prepareAiImage, textBounds };
