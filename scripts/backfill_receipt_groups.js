// 既存データの移行：レシート単位の保存に変える前に、レシートから登録した明細（予算項目ごとの Finance）を
// レシート（Receipt）にまとめて紐付ける。
// レシートからの明細は同じ保存で一度に作られるため、グループ・使用者・登録日時・使用日・内容・支払種別が同じで、
// 商品のタグ（tags）を持つ明細を 1 枚のレシートとみなす。
//
//   node scripts/backfill_receipt_groups.js          # 対象の件数だけ表示（変更しない）
//   node scripts/backfill_receipt_groups.js --apply  # 実際に紐付ける
require('dotenv').config();
const mongoose = require('mongoose');
const Finance = require('../models/finance');
const Receipt = require('../models/receipt');

const dburl = process.env.DB_URL || 'mongodb://localhost:27017/finance';
const apply = process.argv.includes('--apply');

const main = async () => {
  await mongoose.connect(dburl);
  const groups = await Finance.aggregate([
    { $match: { receipt: { $exists: false }, cf: '支出', 'tags.0': { $exists: true } } },
    {
      $group: {
        _id: { group: '$group', user: '$user', entry_date: '$entry_date', date: '$date', content: '$content', payment_type: '$payment_type' },
        ids: { $push: '$_id' },
        total: { $sum: '$amount' },
        externalTax: { $sum: { $cond: [{ $eq: ['$expense_item', '外税'] }, '$amount', 0] } },
        memo: { $first: '$memo' }
      }
    }
  ]);
  const rows = groups.reduce((sum, g) => sum + g.ids.length, 0);
  console.log(`レシート ${groups.length} 枚（明細 ${rows} 件）が対象です`);
  if (!apply) {
    console.log('変更していません。紐付けるには --apply を付けて実行してください。');
    return;
  }
  let done = 0;
  for (const g of groups) {
    const { group, user, entry_date, date, content, payment_type } = g._id;
    const receipt = await Receipt.create({
      group, user, date,
      storeName: content || '',
      total: g.total,
      externalTax: g.externalTax,
      payment_type,
      memo: g.memo || '',
      entry_date: entry_date || new Date()
    });
    // update_date を変えないよう updateMany を使う（findOneAndUpdate の pre フックを通さない）
    await Finance.updateMany({ _id: { $in: g.ids } }, { $set: { receipt: receipt._id } });
    done += 1;
  }
  console.log(`${done} 枚のレシートを紐付けました`);
};

main()
  .catch((err) => { console.error(err); process.exitCode = 1; })
  .finally(() => mongoose.disconnect());
