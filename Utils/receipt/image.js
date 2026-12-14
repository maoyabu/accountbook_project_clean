// レシート画像を OCR 向けに整える。
//  - スマホ写真の向き（EXIF）を反映する
//  - 縦長のレシートでも文字が潰れないよう、幅を基準に縮小する（以前は長辺 1200px で、幅が 400px 程度になっていた）
const fs = require('fs').promises;
const sharp = require('sharp');
const heicConvert = require('heic-convert');

const MAX_WIDTH = 1600;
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

module.exports = { prepareReceiptImage };
