const ExcelJS = require('exceljs');

const categories = [
  ['金融資産', 'EDF4EF', '537B66'],
  ['実物資産', 'F1F5E9', '91A97F'],
  ['無形資産', 'FAF5E7', 'BCA769'],
  ['負債', 'FAF0EB', 'AB7563']
];
const yenFormat = '"¥"#,##0;[Red]-"¥"#,##0;"¥"0';

function buildAssetWorkbook({ assets, totalYen, totalByCf, latestInventory }) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('資産管理', {
    views: [{ showGridLines: false }],
    pageSetup: { paperSize: 9, orientation: 'portrait', fitToPage: true, fitToWidth: 1, fitToHeight: 0,
      // ExcelJS の余白はインチ指定。画面で指定するセンチメートルから変換する。
      margins: { left: 0.5 / 2.54, right: 0.5 / 2.54, top: 0.2 / 2.54, bottom: 0.2 / 2.54, header: 0, footer: 0 }
    }
  });
  sheet.columns = [18, 20, 44, 18, 18, 26].map(width => ({ width }));
  const fill = color => ({ type: 'pattern', pattern: 'solid', fgColor: { argb: `FF${color}` } });
  function merged(range, value) {
    sheet.mergeCells(range);
    sheet.getCell(range.split(':')[0]).value = value;
  }
  merged('A2:F2', '資産状況');
  sheet.getRow(2).height = 30;
  const month = latestInventory?.inventoryMonth && new Date(latestInventory.inventoryMonth);
  merged('A3:F3', month
    ? `${month.getFullYear()}年${String(month.getMonth() + 1).padStart(2, '0')}月の棚卸しを反映（株式・為替は出力時点の評価額）`
    : '現在の登録内容');
  sheet.getRow(3).height = 44;
  merged('A5:D5', '資産合計');
  merged('E5:F5', Number(totalYen || 0));
  sheet.getCell('E5').numFmt = yenFormat;
  sheet.getCell('E5').alignment = { horizontal: 'right', vertical: 'middle' };
  sheet.getRow(5).height = 32;
  for (let col = 1; col <= 6; col++) sheet.getRow(5).getCell(col).fill = fill(totalYen < 0 ? 'FAF0EB' : 'EDF4E7');
  const financialSubtotals = new Map([['普通預金', 0], ['定期預金', 0], ['株式', 0]]);
  assets.filter(asset => asset.asset_cf === '金融資産').forEach(asset => {
    const label = asset.asset_item === '預貯金' ? '普通預金' : asset.asset_item;
    financialSubtotals.set(label, (financialSubtotals.get(label) || 0) + Number(asset.amountYen || 0));
  });
  let summaryRow = 7;
  function summary(name, amount, background, detail = false) {
    const row = summaryRow++;
    merged(`A${row}:D${row}`, name);
    merged(`E${row}:F${row}`, Number(amount || 0));
    sheet.getRow(row).height = 28;
    for (let col = 1; col <= 6; col++) sheet.getRow(row).getCell(col).fill = fill(background);
    sheet.getCell(`A${row}`).alignment = { vertical: 'middle', indent: detail ? 1 : 0 };
    sheet.getCell(`E${row}`).numFmt = yenFormat;
    sheet.getCell(`E${row}`).alignment = { horizontal: 'right', vertical: 'middle' };
  }
  categories.forEach(([name, background]) => {
    summary(name, totalByCf[name], background);
    if (name === '金融資産') financialSubtotals.forEach((amount, label) => summary(`${label} 小計`, amount, 'F5F8F6', true));
  });
  const listHeadingRow = summaryRow + 2;
  const listStartRow = listHeadingRow + 2;
  merged(`A${listHeadingRow}:F${listHeadingRow}`, '資産一覧');
  sheet.getRow(listHeadingRow).height = 28;
  assets.forEach((asset, index) => {
    const row = listStartRow + index * 3;
    sheet.getCell(`A${row}`).value = asset.asset_cf;
    sheet.getCell(`B${row}`).value = asset.asset_item;
    merged(`C${row}:D${row}`, `${asset.content || ''}${asset.code ? `  ${asset.code}` : ''}`);
    merged(`E${row}:F${row}`, asset.isCurrentValuation ? '円換算金額（現在値）' : '円換算金額');
    merged(`E${row + 1}:F${row + 1}`, Number(asset.amountYen || 0));
    sheet.getCell(`E${row + 1}`).numFmt = yenFormat;
    const date = value => value ? new Date(value).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' }) : '-';
    merged(`A${row + 1}:D${row + 1}`, `登録 ${date(asset.entry_date)}  ・  更新 ${date(asset.update_date)}`);
    for (const r of [row, row + 1]) {
      sheet.getCell(`E${r}`).alignment = { horizontal: 'right', vertical: 'middle' };
      sheet.getRow(r).height = r === row + 1 ? 44 : 30;
    }
    // ExcelJSには自動行高がないため、全角文字を考慮して折り返し分の高さを確保する。
    const textWidth = value => Array.from(String(value || '')).reduce((sum, char) => sum + (char.charCodeAt(0) > 255 ? 2 : 1), 0);
    sheet.getRow(row).height = Math.max(30, 22 * Math.max(
      Math.ceil(textWidth(asset.asset_cf) / 12),
      Math.ceil(textWidth(asset.asset_item) / 13),
      Math.ceil(textWidth(sheet.getCell(`C${row}`).value) / 44)
    ));
    const category = categories.find(([name]) => name === asset.asset_cf);
    sheet.getCell(`A${row}`).fill = fill(category?.[1] || 'F6F9F6');
    sheet.getCell(`A${row}`).border = { left: { style: 'medium', color: { argb: `FF${category?.[2] || '537B66'}` } } };
    sheet.getRow(row + 2).height = 8;
    for (let col = 1; col <= 6; col++) {
      const cell = sheet.getRow(row + 1).getCell(col);
      cell.border = { ...cell.border, bottom: { style: 'thin', color: { argb: 'FF000000' } } };
    }
  });
  if (!assets.length) merged(`A${listStartRow}:F${listStartRow}`, '資産はまだ登録されていません。');
  sheet.eachRow(row => row.eachCell(cell => {
    const caption = cell.address === 'A3' || /^登録 /.test(String(cell.value)) || /^円換算金額/.test(String(cell.value));
    cell.font = { name: 'Meiryo', size: 14, color: { argb: caption ? 'FF718075' : 'FF202E29' }, bold: !caption };
    cell.alignment = { vertical: 'middle', wrapText: true, ...cell.alignment };
  }));
  for (const address of ['A2', 'A5', 'E5', `A${listHeadingRow}`]) sheet.getCell(address).font = { name: 'Meiryo', size: 14, bold: true, color: { argb: 'FF365A40' } };
  sheet.pageSetup.printArea = `A1:F${sheet.rowCount}`;
  return workbook;
}

module.exports = { buildAssetWorkbook };
