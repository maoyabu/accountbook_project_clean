const express = require('express');
const router = express.Router();
const { scheduleCron } = require('../Utils/cronSchedule');
const { getTokyoDateParts } = require('../Utils/financeDailySummary');
const mongoose = require('mongoose');
const FinanceUser = require('../models/users');
const fs = require('fs');
const Finance = require('../models/finance');
const { sendMail } = require('../Utils/mailer');
const MatometeStatus = require('../models/matomete_status');
const Group = require('../models/groups');
const MatometeSetting = require('../models/matomete_setting');
const RegularEntry = require('../models/finance_regularEntry');

const isGroupServiceEnabled = (user, groupId, serviceKey) => {
  if (!user) return false;
  const gid = groupId ? groupId.toString() : null;
  if (gid && user.servicesByGroup) {
    const map = user.servicesByGroup;
    const groupServices = typeof map.get === 'function' ? map.get(gid) : map[gid];
    if (groupServices && typeof groupServices[serviceKey] === 'boolean') {
      return groupServices[serviceKey];
    }
  }
  return true;
};

//　メール送信者の定義
const url = process.env.BASE_URL;

//1週間以上入力が無いと、リマインドメールを送る
const dayjs = require('dayjs');
const {
  resolveRecipientName,
  resolveReminderDays,
  daysSinceLastEntry,
  shouldSendInactivityReminder,
  buildInactivityReminderMail
} = require('../Utils/inactivityReminder');

// ユーザーごとに最後の入力日を調べてリマインド
async function sendInactivityReminders(job) {
  const users = await FinanceUser.find({});
  console.log(`[家計簿リマインダー] 対象ユーザー ${users.length} 人 / 参照コレクション: ${Finance.collection.name}（キー: user = User._id）`);

  for (const user of users) {
    if (user.isMail === false) continue;
    if (!user.email) continue;

    try {
      const entryCount = await Finance.countDocuments({ user: user._id });
      const latestEntry = await Finance.findOne({ user: user._id })
        .sort({ date: -1 }) // 最新の日付を取得
        .select('date')
        .lean();

      const lastDate = latestEntry?.date;
      const days = daysSinceLastEntry(lastDate);
      const reminderDays = resolveReminderDays(user);
      const send = shouldSendInactivityReminder(days, reminderDays);
      const name = resolveRecipientName(user);

      console.log(`[家計簿リマインダー] user=${user._id} 名前=${name ? 'あり' : 'なし'} 件数=${entryCount} 最終入力=${lastDate ? `${dayjs(lastDate).format('YYYY-MM-DD')}（${Object.prototype.toString.call(lastDate).slice(8, -1)}型）` : 'なし'} 経過=${days ?? '-'}日 しきい値=${reminderDays}日 送信=${send ? 'する' : 'しない'}`);

      if (!send) continue;

      const mail = buildInactivityReminderMail({ name, days, url: process.env.BASE_URL });
      await sendMail({ to: user.email, ...mail });
      job?.count('送信');
    } catch (err) {
      if (job) job.warn(`[家計簿リマインダー] user=${user._id} の処理でエラー`, err);
      else console.error(`[家計簿リマインダー] user=${user._id} の処理でエラー:`, err);
    }
  }
}
//メールを送るのは毎日朝8時
scheduleCron('0 8 * * *', (job) => {
  console.log('⏰ 毎日の未入力チェックを開始');
  if (mongoose.connection.readyState !== 1) return;
  return sendInactivityReminders(job).catch(error => job.fail(error));
}, {
  name: '家計簿未入力リマインダー',
  timezone: 'Asia/Tokyo',
  noOverlap: true
});


//「まとめて入力」のリマインドメールを送る
const sendReminders = async (job) => {
    try {
      const users = await FinanceUser.find({});
  
      for (const user of users) {
        if (user.isMail === false) continue;
        if (!user.email) continue;
        const entryCount = await RegularEntry.countDocuments({ user: user._id, isDisabled: { $ne: true } });
        if (entryCount === 0) continue;
  
        await sendMail({
          to: user.email,
          subject: `【リマインダー】${user.displayname}さん、${new Date().getMonth()}月分のまとめて入力をお忘れ無く！`,
          templateName: 'matometeReminder',
          templateData: {
            displayname: user.displayname,
            month: new Date().getMonth(),
            url
          }        });
  
        console.log(`✅ ${user.username} にメール送信済み`);
        job?.count('送信');
      }
    } catch (err) {
      if (job) job.fail(err);
      else console.error('❌ リマインダー送信エラー:', err);
    }
  };

//cronを使って定期作業のスケジューリング
  // 「まとめて入力」　毎月1日 AM9:00 に実行
  scheduleCron('0 9 1 * *', (job) => {
    if (mongoose.connection.readyState !== 1) return;
    return sendReminders(job);
  }, {
    name: 'まとめて入力リマインダー（毎月1日）',
    timezone: 'Asia/Tokyo',
    noOverlap: true
  });

// まとめて入力 催促メール（毎日8時、前月分の未完了をチェック）
scheduleCron('0 * * * *', async (job) => {
  if (mongoose.connection.readyState !== 1) return;
  try {
    const today = new Date();
    const prevMonthDate = new Date(today.getFullYear(), today.getMonth() - 1, 1);
    const monthKey = `${prevMonthDate.getFullYear()}-${String(prevMonthDate.getMonth() + 1).padStart(2, '0')}`;

    const users = await FinanceUser.find({ isMail: { $ne: false } }).populate('groups');

    for (const user of users) {
      if (!user.email) continue;
      if (user.matometeReminderEnabled === false) continue;

      for (const group of user.groups || []) {
        if (!isGroupServiceEnabled(user, group._id, 'finance')) continue;
        const setting = await MatometeSetting.findOne({ group: group._id });
        const reminderDays = Number.isInteger(setting?.reminderDays) ? setting.reminderDays : 7;
        const reminderHour = Number.isInteger(setting?.reminderHour) ? setting.reminderHour : 8;
        if (getTokyoDateParts(today).hour !== reminderHour) continue;
        if (today.getDate() < reminderDays + 1) continue;

        const entryCount = await RegularEntry.countDocuments({
          user: user._id,
          group: group._id,
          isDisabled: { $ne: true }
        });
        if (entryCount === 0) continue;

        const status = await MatometeStatus.findOne({
          user: user._id,
          group: group._id,
          month: monthKey
        });

        if (status?.completed) continue;
        if (status?.reminderSentAt) continue;

        await sendMail({
          to: user.email,
          subject: '【至急】前月のまとめ入力を至急実施してください。',
          templateName: 'matometeNag',
          templateData: {
            displayname: user.displayname || user.username,
            month: monthKey,
            groupName: group.group_name || 'グループ未設定',
            url
          }
        });

        await MatometeStatus.findOneAndUpdate(
          { user: user._id, group: group._id, month: monthKey },
          { reminderSentAt: new Date() },
          { upsert: true }
        );
        job.count('送信');
      }
    }
  } catch (err) {
    job.fail(err);
  }
}, {
  name: 'まとめて入力催促メール',
  timezone: 'Asia/Tokyo',
  noOverlap: true
});

const enableDriveBackup = process.env.ENABLE_DRIVE_BACKUP === 'true';
const folderId = '1-V9mDw7x_186mMT2RxWAkxJVFACRfgnT';

async function backupToDrive() {
    if (!enableDriveBackup) {
      console.warn('⚠️ Google Driveバックアップは無効化されています (ENABLE_DRIVE_BACKUP!=true)');
      return;
    }

    let drive;
    try {
      const { google } = require('googleapis');
      const auth = new google.auth.GoogleAuth({
        keyFile: 'credentials.json',
        scopes: ['https://www.googleapis.com/auth/drive.file']
      });
      drive = google.drive({ version: 'v3', auth });
    } catch (err) {
      console.error('❌ Google Drive クライアント初期化失敗:', err);
      throw err;
    }

    fs.mkdirSync('./backup', { recursive: true }); // ← フォルダがなければ作成

  const data = await Finance.find({}).lean();
  const filePath = './backup/finance_backup.json';
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2));

  // Google Driveにアップロード（同じ名前のファイルを検索→更新 or 新規作成）
  const fileName = 'finance_backup.json';

  // 既存ファイルがあるか検索
  const existingFiles = await drive.files.list({
    q: `'${folderId}' in parents and name='finance_backup.json' and trashed=false`,
    fields: 'files(id, name)'
  });

  if (existingFiles.data.files.length > 0) {
    const fileId = existingFiles.data.files[0].id;
    await drive.files.update({
      fileId,
      media: {
        mimeType: 'application/json',
        body: fs.createReadStream(filePath)
      }
    });
    console.log('✅ 上書きアップロード完了');
  } else {
    await drive.files.create({
      requestBody: {
        name: fileName,
        mimeType: 'application/json',
        parents: [folderId]
      },
      media: {
        mimeType: 'application/json',
        body: fs.createReadStream(filePath)
      }
    });
    console.log('✅ 新規アップロード完了');
  }
}

if (enableDriveBackup) {
  scheduleCron('0 9 * * 1', () => {
      console.log('⏰ 毎週のバックアップ実行');
      return backupToDrive();
    }, { name: 'Google Driveバックアップ' });
}


module.exports = router;
