const express = require('express');
const router = express.Router();
const FinanceUser = require('../models/users');
const passport = require('passport');
const { isLoggedIn, logAction } = require('../middleware');
const crypto = require('crypto');
const nodemailer = require('nodemailer');
const { sendMail } = require('../Utils/mailer');
const Group = require('../models/groups');
const RegularEntry = require('../models/finance_regularEntry');
const Log = require('../models/log'); // 上部で読み込み
const { getSafeReferrerPath } = require('../Utils/safeRedirect');
const { getReceiptAiView, loadReceiptAiConfig, saveReceiptAiSetting, deleteReceiptAiSetting } = require('../Utils/receipt/aiSettings');
const { ANALYSIS_PROVIDERS, callStructured } = require('../Utils/receipt/providers');
const { OCR_PROVIDERS, recognizeText } = require('../Utils/receipt/ocr');
const {
    hashToken,
    normalizeEmail,
    sendRegistrationVerification
} = require('../Utils/registrationVerification');
const GROUP_SERVICE_KEYS = ['allaboutme', 'finance', 'assets', 'message'];

// 必要なモジュール
const multer = require('multer');
const { getStorage } = require('../cloudinary'); // cloudinary config
const upload = () => multer({ storage: getStorage() });

//Topページの表示
router.get('/top', (req,res) => {
    res.render('common/top');
});

//Guideページの表示
router.get('/guide', (req, res) => {
    res.render('common/guide', {
        user: req.user
    });
});

//利用規約ページの表示
router.get('/kiyaku', (req,res) => {
    res.render('common/kiyaku', {
        user: req.user
    });
});

//個人情報保護方針の表示
router.get('/privacy', (req,res) => {
    res.render('common/privacy',{
        user: req.user
    });
});

//ユーザー登録画面の表示
router.get('/register', (req, res) => {
    res.render('users/login', {
        page: 'login',
        activeTab: 'register',
        selectedService: req.session?.activeService || 'finance',
        formData: {},   // 初期値として空のオブジェクトを渡す
        errors: {},     // 初期値として空のオブジェクトを渡す
        query: req.query
    });
});

//ユーザー登録処理
router.post('/register', async (req, res, next) => {
    const { username, password, password_check } = req.body;
    const email = normalizeEmail(req.body.email);
    let errors = {};

    if (!username) errors.username = 'ユーザー名を入力してください';
    if (!email) errors.email = 'メールアドレスを入力してください';
    if (!password) errors.password = 'パスワードを入力してください';
    else if (password !== password_check) errors.password = 'パスワードが一致しません';
    else if (password.length < 8) errors.password = 'パスワードは8文字以上で入力してください';

    if (Object.keys(errors).length > 0) {
        return res.render('users/login', {
            page: 'login',
            activeTab: 'register',
            selectedService: req.session?.activeService || 'finance',
            errors,
            formData: { username, email },
            query: req.query
        });
    }
    const groupId = req.body.group || req.query.group;
    try {
        const user = new FinanceUser({
            username: String(username).trim(),
            email,
            emailVerified: false,
            pendingGroup: groupId || undefined
        });
        // ✅ 管理者アカウントの自動設定（特定のメールアドレス）
        if (email === process.env.ADMIN_EMAIL) {
            user.isAdmin = true;
        }
        const registeredUser = await FinanceUser.register(user, password);
        const baseUrl = process.env.BASE_URL || `${req.protocol}://${req.get('host')}`;
        try {
            await sendRegistrationVerification(registeredUser, baseUrl);
        } catch (mailError) {
            // メールを受け取れない仮登録は残さず、同じ情報で再試行できるようにする。
            await FinanceUser.deleteOne({ _id: registeredUser._id, emailVerified: false });
            console.error('会員登録確認メールの送信に失敗:', mailError);
            req.flash('error', '確認メールを送信できませんでした。時間をおいて再度お試しください。');
            return res.redirect('/register');
        }

        req.flash('success', `${email} に確認メールを送信しました。メール内のボタンから会員登録を完了してください。`);
        return res.redirect('/login');

    } catch (e) {
        if (e.code === 11000 && e.keyPattern?.email) {
            req.flash('error', 'そのメールアドレスはすでに登録されています');
        } else {
            req.flash('error', e.message); // その他のエラー
        }
        return res.redirect('/register');
    }
});

router.post('/resend-verification', async (req, res) => {
    const email = normalizeEmail(req.body.email);
    try {
        const user = await FinanceUser.findOne({ email, emailVerified: false });
        if (user) {
            const baseUrl = process.env.BASE_URL || `${req.protocol}://${req.get('host')}`;
            await sendRegistrationVerification(user, baseUrl);
        }
        // アカウントの有無を外部から判別できない共通メッセージにする。
        req.flash('success', '未確認の登録がある場合は、確認メールを再送しました。');
    } catch (error) {
        console.error('会員登録確認メールの再送に失敗:', error);
        req.flash('error', '確認メールを送信できませんでした。時間をおいて再度お試しください。');
    }
    return res.redirect('/login');
});

// 確認メール内の「会員登録を完了する」ボタンから登録を確定する。
router.get('/verify-email/:token', async (req, res, next) => {
    try {
        const user = await FinanceUser.findOne({
            emailVerificationToken: hashToken(req.params.token),
            emailVerificationExpires: { $gt: new Date() },
            emailVerified: false
        });
        if (!user) {
            req.flash('error', '確認リンクが無効または期限切れです');
            return res.redirect('/login');
        }

        if (user.pendingGroup) {
            const group = await Group.findById(user.pendingGroup);
            if (group) {
                const invitePermission = (group.invitedUserServicePermissions || []).find(
                    entry => normalizeEmail(entry.email) === user.email
                );
                if (!user.groups.some(id => id.equals(group._id))) user.groups.push(group._id);
                if (invitePermission) {
                    user.servicesByGroup.set(String(group._id), Object.fromEntries(
                        GROUP_SERVICE_KEYS.map(key => [key, invitePermission.services?.[key] !== false])
                    ));
                }
                if (!group.members.some(id => id.equals(user._id))) group.members.push(user._id);
                group.invitedUsers = group.invitedUsers.filter(invited => normalizeEmail(invited) !== user.email);
                group.invitedUserServicePermissions = (group.invitedUserServicePermissions || []).filter(
                    entry => normalizeEmail(entry.email) !== user.email
                );
                await group.save();
            }
        }

        user.emailVerified = true;
        user.emailVerifiedAt = new Date();
        user.emailVerificationToken = undefined;
        user.emailVerificationExpires = undefined;
        user.pendingGroup = undefined;
        await user.save();

        req.flash('success', '会員登録が完了しました。ログインしてください。');
        return res.redirect('/login');
    } catch (error) {
        return next(error);
    }
});

//ログインの画面表示
router.get('/login', (req, res) => {
    res.render('users/login',{
        page: 'login', // ←これがないとエラーになる構成だった
        activeTab: 'login',
        selectedService: req.session?.activeService || 'finance',
        formData: {},
        errors: {},
        query: req.query
    });
});

//ログイン処理
router.post('/login',
  async (req, res, next) => {
    const { username, password } = req.body;
    const selectedService = req.body.service === 'myself' ? 'myself' : 'finance';
    req.session.activeService = selectedService;

    const user = await FinanceUser.findOne({
      $or: [{ username: username }, { email: username }]
    });

    if (!user) {
      req.flash('error', 'ユーザー名またはメールアドレスが無効です');
      return res.redirect('/login');
    }

    if (user.emailVerified === false) {
      req.flash('error', 'メールアドレスの確認が完了していません。確認メール内のボタンを押してください。');
      return res.redirect('/login');
    }

    req.body.username = user.username;
    next();
  },
  passport.authenticate('local', {
    failureFlash: true,
    failureRedirect: '/login'
  }),
  async (req, res) => {
    const user = await FinanceUser.findById(req.user._id).populate('groups');

    // ✅ ログイン成功ログを記録
    await Log.create({
      type: 'login',
      username: user.username,
      userId: user._id,
      ip: req.ip,
      success: true
    });

    if (user.groups.length > 0) {
      req.session.activeGroupId = user.groups[0]._id;
      await logAction({ req, action: 'ログイン', target: 'ユーザー' });
      req.flash('success', `ようこそ！${req.user.username}さん、おかえりなさい！`);
      const fallbackUrl = req.session.activeService === 'myself'
        ? '/myself/top'
        : req.session.activeService === 'message'
          ? '/message/top'
          : '/finance/top';
      const redirectUrl = req.session.returnTo || fallbackUrl;
      delete req.session.returnTo;
      return res.redirect(redirectUrl);
    } else {
      req.flash('success', `${req.user.username}さん、まず始めにグループの作成をするか、グループの管理者から招待を受けて下さい`);
      return res.redirect('/setting');
    }
  }
);

//ログアウト処理
router.get('/logout', (req, res) => {
    req.logout(function(err) {
        if (err) {
            return next(err);
        }
        req.flash('success', 'ログアウトしました');
        res.redirect('/login');
    });
});

// サービス切替
router.post('/service/select', isLoggedIn, (req, res) => {
    const selectedService = req.body.service === 'message'
      ? 'message'
      : req.body.service === 'myself'
        ? 'myself'
        : 'finance';
    const serviceKey = selectedService === 'myself' ? 'allaboutme' : selectedService;
    const groupId = req.session.activeGroupId?.toString();
    const activeGroup = req.user.groups?.find(group => String(group?._id) === String(groupId || ''));
    const isGroupOwner = activeGroup && String(activeGroup.createdBy?._id || activeGroup.createdBy) === String(req.user._id);
    const groupServices = groupId && req.user.servicesByGroup && !isGroupOwner
      ? (typeof req.user.servicesByGroup.get === 'function'
        ? req.user.servicesByGroup.get(groupId)
        : req.user.servicesByGroup[groupId])
      : null;
    if (groupServices && groupServices[serviceKey] === false) {
      req.flash('error', 'このグループでは選択したサービスを利用できません');
      return res.redirect('/setting');
    }
    req.session.activeService = selectedService;
    const redirectUrl = selectedService === 'myself'
      ? '/myself/top'
      : selectedService === 'message'
        ? '/message/top'
        : '/finance/top';
    res.redirect(redirectUrl);
});

//パスワード再設定の画面の表示
router.get('/forgot-password', (req, res) => {
    res.render('users/forgot-password');  // forgot-password.ejsを表示
});

//パスワード変更画面の表示
router.get('/reset-password', isLoggedIn, async (req, res) => {
    const user = await FinanceUser.findById(req.user._id).populate('groups');
    res.render('users/reset-password', {
        currentUser: user
    });
});

//パスワード変更処理
router.post('/reset-password', isLoggedIn, async (req, res) => {
    const { currentPassword, newPassword, confirmPassword } = req.body;

    if (newPassword !== confirmPassword) {
        req.flash('error', '新しいパスワードが一致しません');
        return res.redirect('/reset-password');
    }

    try {
        const user = await FinanceUser.findById(req.user._id);
        const isMatch = await user.authenticate(currentPassword);

        if (!isMatch.user) {
            req.flash('error', '現在のパスワードが間違っています');
            return res.redirect('/reset-password');
        }

        await user.setPassword(newPassword);
        await user.save();

        req.flash('success', 'パスワードを変更しました');
        res.redirect('/profile');
    } catch (err) {
        console.error('パスワード変更エラー:', err);
        req.flash('error', 'パスワードの変更に失敗しました');
        res.redirect('/reset-password');
    }
});

//パスワード忘れのメール送信
router.post('/forgot-password', async (req, res) => {
    const { email } = req.body;
    const user = await FinanceUser.findOne({ email });
    if (!user) {
        req.flash('error', 'そのメールアドレスは登録されていません');
        return res.redirect('/forgot-password');
    }

    const token = crypto.randomBytes(20).toString('hex');
    user.resetPasswordToken = token;
    user.resetPasswordExpires = Date.now() + 3600000; // 1時間有効
    await user.save();

    const baseUrl = (process.env.BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
    const resetUrl = `${baseUrl}/reset/${token}`;

    await sendMail({
      to: user.email,
      subject: 'パスワードリセット',
      templateName: 'passwordReset',
      templateData: {
        username: user.username,
        resetUrl
      }
    });

    req.flash('success', 'パスワード再設定用のリンクをメールで送信しました');
    res.redirect('/login');
});

// パスワードリセット画面表示
router.get('/reset/:token', async (req, res) => {
    const user = await FinanceUser.findOne({
        resetPasswordToken: req.params.token,
        resetPasswordExpires: { $gt: Date.now() }
    });

    if (!user) {
        req.flash('error', 'パスワードリセットリンクが無効または期限切れです');
        return res.redirect('/forgot-password');
    }

    res.render('users/change-password', { token: req.params.token });
});

// パスワードリセット処理（新しいパスワードを保存）
router.post('/reset/:token', async (req, res) => {
    const { password, confirm } = req.body;

    if (password !== confirm) {
        req.flash('error', 'パスワードが一致しません');
        return res.redirect(getSafeReferrerPath(req, '/users/forgot-password'));
    }

    const user = await FinanceUser.findOne({
        resetPasswordToken: req.params.token,
        resetPasswordExpires: { $gt: Date.now() }
    });

    if (!user) {
        req.flash('error', 'パスワードリセットリンクが無効または期限切れです');
        return res.redirect('/forgot-password');
    }

    try {
        await user.setPassword(password);
        user.resetPasswordToken = undefined;
        user.resetPasswordExpires = undefined;
        await user.save();

        if (user.emailVerified === false) {
            req.flash('success', 'パスワードを更新しました。確認メールから会員登録を完了してください。');
            return res.redirect('/login');
        }

        req.login(user, err => {
            if (err) {
                console.error('ログインエラー:', err);
                req.flash('error', 'パスワードは更新されましたが自動ログインに失敗しました');
                return res.redirect('/login');
            }
            req.flash('success', 'パスワードが正常にリセットされました');
            res.redirect('/finance/list');
        });
    } catch (err) {
        console.error('パスワードリセット処理エラー:', err);
        req.flash('error', 'エラーが発生しました');
        res.redirect('/forgot-password');
    }
});


// ユーザー退会処理
router.post('/unsubscribe', isLoggedIn, async (req, res) => {
    try {
        const user = await FinanceUser.findById(req.user._id).populate('groups');
        const currentDate = new Date();
        const timestamp = currentDate.toISOString().slice(0,10).replace(/-/g, '');
        const suffix = `deleteduser${timestamp}_${Math.floor(1000 + Math.random() * 9000)}`;

        // グループオーナー確認
        const ownedGroups = await Group.find({ createdBy: user._id });
        if (ownedGroups.length > 0) {
            req.flash('error', 'グループのオーナーになっているため退会できません。他のメンバーにオーナー権限を譲渡してください。');
            return res.redirect('/profile');
        }

        // ユーザー情報の変更（プライバシー情報の削除）
        user.username = `${user.username}_${suffix}`;
        user.displayname = user.displayname ? `${user.displayname}_${suffix}` : '';
        user.email = `deleted_${suffix}@example.com`;
        user.birth_date = undefined;
        user.avatar = undefined;
        user.unsubscribe_date = currentDate;
        await user.save();

        // 関連データの削除
        await Promise.all([
            require('../models/finance_assets').deleteMany({ user: user._id }),
            require('../models/allaboutme_eventcal').deleteMany({ user: user._id }),
            require('../models/allaboutme_wantolist').deleteMany({ user: user._id }),
            RegularEntry.deleteMany({ user: user._id })
        ]);

        req.logout(err => {
            if (err) {
                console.error('ログアウトエラー:', err);
            }
            req.flash('success', '退会処理が完了しました。ご利用ありがとうございました。');
            res.redirect('/login');
        });

    } catch (err) {
        console.error('退会処理エラー:', err);
        req.flash('error', '退会処理中にエラーが発生しました');
        res.redirect('/profile');
    }
});

//設定画面の表示
router.get('/setting', isLoggedIn, async (req,res, next) => {
  try {
    const groups = await Group.find({ members: req.user._id })
      .populate('createdBy')
      .populate('members');
    const requestedGroupId = typeof req.query.groupId === 'string' ? req.query.groupId : '';
    const selectedGroup = groups.find(group => group._id.toString() === requestedGroupId)
      || groups.find(group => group._id.toString() === String(req.session.activeGroupId || ''))
      || groups[0]
      || null;
    const receiptAi = await getReceiptAiView(req.user._id);
    res.render('setting', {
      page: 'setting',
      groups,
      selectedGroup,
      receiptAi,
      analysisProviders: ANALYSIS_PROVIDERS,
      ocrProviders: OCR_PROVIDERS,
      settingsSection: req.query.section || (selectedGroup ? 'group-management' : 'group-list')
    });
  } catch (err) {
    next(err);
  }
});

//プロフィール設定 表示 2）参加しているグループ、3）管理者かどうかを表示させる
router.get('/profile', isLoggedIn, async (req, res) => {
    try {
      const Resume = require('../models/resume');
      const user = await FinanceUser.findById(req.user._id)
        .populate({
          path: 'groups',
          populate: { path: 'createdBy' }
        })
        // .populate('resume'); // resume を populate

      const resume = await Resume.findOne({ user: user._id });
      // activeGroupIdをEJSに渡す
      res.render('profile', {
        user,  // ユーザー情報
        activeGroupId: req.session.activeGroupId,  // activeGroupIdを渡す
        availableServices: ['allaboutme', 'finance', 'asset'],
        resume
      });
    } catch (err) {
      console.error('プロフィール取得エラー:', err);
      req.flash('error', 'プロフィールの取得に失敗しました');
      res.redirect('/login');
    }
  });

//プロフィールの更新
router.put('/profile/:id', isLoggedIn, (req, res, next) => {
  const uploadAvatar = upload().single('avatar');
  uploadAvatar(req, res, function (err) {
    if (err) {
      req.flash('error', '画像のアップロードに失敗しました');
      return res.redirect('/profile');
    }

    // ここからは通常の非同期ルート
    (async () => {
      try {
        const user = await FinanceUser.findById(req.params.id);
        if (!user) {
          req.flash('error', 'ユーザーが見つかりませんでした');
          return res.redirect('/profile');
        }

        user.displayname = req.body.displayname;
        user.email = req.body.email;
        user.birth_date = req.body.birth_date ? new Date(req.body.birth_date) : null;
        user.blood = req.body.blood;
        user.sex = req.body.sex;
        user.rh = req.body.rh;
        user.update_date = new Date();
        user.isMail = req.body.isMail === 'true' || req.body.isMail === 'on';
        user.matometeReminderEnabled = req.body.matometeReminderEnabled === 'true' || req.body.matometeReminderEnabled === 'on';
        const inactivityDays = Number(req.body.inactivityReminderDays);
        user.inactivityReminderDays = Number.isInteger(inactivityDays) && inactivityDays >= 1 && inactivityDays <= 31
          ? inactivityDays
          : 3;

        // 利用サービスの設定を保存（グループ別）
        const rawGroupServices = req.body.services_by_group || {};
        const servicesByGroup = {};
        (user.groups || []).forEach((gid) => {
          const key = gid.toString();
          const entry = rawGroupServices[key] || {};
          servicesByGroup[key] = {
            allaboutme: entry.allaboutme === 'true' || entry.allaboutme === 'on',
            finance: entry.finance === 'true' || entry.finance === 'on',
            assets: entry.assets === 'true' || entry.assets === 'on',
            message: entry.message === 'true' || entry.message === 'on'
          };
        });
        user.servicesByGroup = servicesByGroup;

        if (req.file) {
          user.avatar = req.file.path;
        }

        await user.save();
        req.flash('success', 'プロフィールを更新しました');
        await logAction({ req, action: 'プロフィールの更新', target: 'プロフィール' });
        res.redirect('/profile');
      } catch (e) {
        req.flash('error', '更新中に問題が発生しました');
        res.redirect('/profile');
      }
    })();
  });
});

// レシート読み取りに使う AI の設定（利用者ごと。API キーは暗号化して保存）
router.post('/setting/receipt-ai', isLoggedIn, async (req, res) => {
  try {
    const result = await saveReceiptAiSetting(req.user._id, req.body || {});
    if (!result.ok) {
      req.flash('error', result.message);
    } else if (result.view.isReady) {
      await logAction({ req, action: '更新', target: 'レシート読み取りのAI設定' });
      req.flash('success', 'レシート読み取りの AI 設定を保存しました。「接続を確認」で API キーが使えるか確かめられます。');
    } else {
      req.flash('error', '設定を保存しましたが、API キーが足りないため、レシート読み取りはまだ使えません。');
    }
  } catch (err) {
    console.error('レシートAI設定の保存エラー:', err);
    req.flash('error', err.code === 'no_secret' ? err.message : 'レシート読み取りの AI 設定を保存できませんでした');
  }
  res.redirect('/setting?section=receipt-ai');
});

router.delete('/setting/receipt-ai', isLoggedIn, async (req, res) => {
  try {
    await deleteReceiptAiSetting(req.user._id);
    await logAction({ req, action: '削除', target: 'レシート読み取りのAI設定' });
    req.flash('success', 'レシート読み取りの AI 設定と API キーを削除しました。');
  } catch (err) {
    console.error('レシートAI設定の削除エラー:', err);
    req.flash('error', 'レシート読み取りの AI 設定を削除できませんでした');
  }
  res.redirect('/setting?section=receipt-ai');
});

// 保存済みの API キーで、文字認識と明細化の AI に小さな問い合わせをして、使えるかを確かめる
const TEST_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['ok'],
  properties: { ok: { type: 'boolean' } }
};
const testErrorMessage = (err) => {
  if (err?.code === 'invalid_api_key') return 'API キーが使えません。キーが正しいか、利用が有効になっているかを確認してください。';
  if (err?.code === 'quota') return '利用上限に達しています。契約・支払いの状況を確認してください。';
  if (err?.code === 'model_not_found') return 'このモデルは使えません（提供終了または名前の誤り）。一覧から別のモデルを選んで保存し直してください。';
  return `接続できませんでした（${String(err?.message || err).slice(0, 200)}）`;
};

router.post('/setting/receipt-ai/test', isLoggedIn, async (req, res) => {
  let config;
  try {
    config = await loadReceiptAiConfig(req.user._id);
  } catch (err) {
    config = null;
  }
  if (!config) {
    return res.status(400).json({ success: false, message: '先に AI と API キーを保存してください。' });
  }
  const results = {};
  if (config.ocr.provider === 'none') {
    results.ocr = { ok: true, message: '文字認識は使わない設定です。' };
  } else {
    try {
      const sharp = require('sharp');
      const image = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#ffffff' } }).jpeg().toBuffer();
      await recognizeText({ provider: config.ocr.provider, apiKey: config.ocr.apiKey, imageBuffer: image, timeoutMs: 10000 });
      results.ocr = { ok: true, message: `${OCR_PROVIDERS[config.ocr.provider].label} に接続できました。` };
    } catch (err) {
      results.ocr = { ok: false, message: testErrorMessage(err) };
    }
  }
  const models = [...new Set([config.analysis.model, config.analysis.retryModel].filter(Boolean))];
  const analysisMessages = [];
  let analysisOk = true;
  for (const model of models) {
    try {
      await callStructured({
        provider: config.analysis.provider,
        apiKey: config.analysis.apiKey,
        model,
        system: '接続確認です。{"ok": true} を返してください。',
        messages: [{ role: 'user', text: '接続確認' }],
        schema: TEST_SCHEMA,
        timeoutMs: 20000
      });
      analysisMessages.push(`${model}：接続できました。`);
    } catch (err) {
      analysisOk = false;
      analysisMessages.push(`${model}：${testErrorMessage(err)}`);
    }
  }
  results.analysis = { ok: analysisOk, message: analysisMessages.join(' ') };
  res.json({ success: results.ocr.ok && results.analysis.ok, results });
});

module.exports = router;
