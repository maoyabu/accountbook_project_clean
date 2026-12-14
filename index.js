// 起動デバッグ用（どこで止まっているかを特定）
// サーバー動作ログへの記録（起動直後は DB 未接続のため記録されないことがある）
const recordProcessError = (name, error) => {
  require('./Utils/serverLogger')
    .recordServerEvent({ kind: 'error', name, status: 'failure', error })
    .catch(() => {});
};
process.on('uncaughtException', (err) => {
  console.error('❌ uncaughtException:', err);
  recordProcessError('uncaughtException', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('❌ unhandledRejection:', reason);
  recordProcessError('unhandledRejection', reason);
});
require('dotenv').config();
const path = require('path');
const fs = require('fs');

// 🔐 Google Cloud 認証情報 (Base64文字列 → .jsonファイルに復元)
if (process.env.GOOGLE_APPLICATION_CREDENTIALS_BASE64 && process.env.NODE_ENV === 'production') {
  const configDir = path.join(__dirname, 'config');
  const credentialsPath = path.join(configDir, 'accountbook.json');
  const raw = String(process.env.GOOGLE_APPLICATION_CREDENTIALS_BASE64 || '').trim();

  // configディレクトリが存在しなければ作成
  if (!fs.existsSync(configDir)) {
    fs.mkdirSync(configDir, { recursive: true });
  }

  let jsonText = raw;
  if (!raw.startsWith('{')) {
    try {
      jsonText = Buffer.from(raw, 'base64').toString('utf-8');
    } catch (err) {
      console.error('❌ Google 認証情報のBase64デコードに失敗:', err);
      jsonText = '';
    }
  }

  try {
    JSON.parse(jsonText);
    fs.writeFileSync(credentialsPath, jsonText);
    process.env.GOOGLE_APPLICATION_CREDENTIALS = credentialsPath;
    console.log('✅ Google 認証情報ファイルを書き出しました');
  } catch (err) {
    console.error('❌ Google 認証情報がJSONとして不正です。BASE64はサービスアカウントJSON全体を設定してください。');
    delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
  }
}
const express = require('express');
const app = express();

// Basic security hardening
app.disable('x-powered-by');
// Heroku など本番環境だけ HTTPS リダイレクト
if (process.env.NODE_ENV === 'production') {
  app.enable('trust proxy');
app.use((req, res, next) => {
  if (req.hostname === 'allaboutme.jp') {
    return res.redirect(301, `https://www.allaboutme.jp${req.url}`);
  }
  next();
});
}
const mongoose = require('mongoose');
const methodOverride = require('method-override');
const ejsMate = require('ejs-mate');
const ExpressError = require('./Utils/ExpressError');
const session = require('express-session');

// ✅ ここから下は後半で参照しているので必ず require する
const flash = require('./Utils/flash');
const passport = require('passport');
const LocalStrategy = require('passport-local').Strategy;
const FinanceUser = require('./models/users');
const FinanceCloseStatus = require('./models/finance_close_status');
const FinanceCloseYearStatus = require('./models/finance_close_year_status');
const Group = require('./models/groups');
const {
  normalizeFiscalStartMonth,
  getPreviousFiscalYearMeta,
  getFiscalYearStartDateInCalendarYear
} = require('./Utils/fiscalYear');
const { buildQuickMenuItems } = require('./Utils/financeQuickMenu');

const googlePhotosRouter = require('./routes/googlePhotos');
const ocrRoutes = require('./routes/ocr');

const financeRoutes = require('./routes/finance');
const userRoutes = require('./routes/users');
const outputRoutes = require('./routes/output');
const groupRoutes = require('./routes/groups');
const manageRoutes = require('./routes/manage');
const matometeRoutes = require('./routes/matomete');
const assetRoutes = require('./routes/asset');
const allaboutmeRoutes = require('./routes/allaboutme');
const eventcal2Routes = require('./routes/eventcal2');
const myTopRoutes = require('./routes/myTop');
const myselfRoutes = require('./routes/myself');
const adminRoutes = require('./routes/admin');
const supportRoutes = require('./routes/support');
const historyRoutes = require('./routes/history');
const gchatRoutes = require('./routes/gchat');
const relationRoutes = require('./routes/relation');
const secureNoteRoutes = require('./routes/secureNote');
const resumeRoutes = require('./routes/resume');
const plannerRoutes = require('./routes/planner');
const messageRoutes = require('./routes/message');

// iOS App の API ルート
const apiAuthRoutes = require('./routes/api/apiAuth');
const apiGroupsRoutes = require('./routes/api/apiGroups');
const apiFinanceRoutes = require('./routes/api/apiFinance');
const apiSupportRoutes = require('./routes/api/apiSupport');
const apiSettingsRoutes = require('./routes/api/apiSettings');
const apiMatometeRoutes = require('./routes/api/apiMatomete');
const apiMusicRoutes = require('./routes/api/apiMusic');

const MessageSetting = require('./models/messageSetting');
const MessageStatus = require('./models/messageStatus');
const { sendMail } = require('./Utils/mailer');

const { setActiveGroup } = require('./middleware');
const { logPageAccess } = require('./middleware');
const { recordServerEvent } = require('./Utils/serverLogger');
const apiCategoryMapping = require('./routes/api/apiCategoryMapping');

const MongoStore = require('connect-mongo');

// MongoDB接続設定
const dburl = process.env.DB_URL || 'mongodb://localhost:27017/finance';
// const dburl = process.env.DB_URL;
mongoose.connect(dburl)
    .then(() => {
        console.log('MongoDBコネクションOK！！');
        recordServerEvent({
          name: 'サーバー起動',
          summary: `NODE_ENV=${process.env.NODE_ENV || 'development'} / Node ${process.version}`
        });
    })
    .catch(err => {
        console.log('MongoDBコネクションエラー！！！');
        console.log(err);
    });

//formのリクエストが来たときにパースしてreq.bodyに入れてくれる
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(methodOverride('_method'));
app.engine('ejs', ejsMate);
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname,'views'));

//publicディレクトリを静的ファイルとして使える様にする
app.use(express.static(path.join(__dirname,'public')));

const appIconPath = path.join(__dirname, 'public/images/App_icon.png');
app.get(['/favicon.ico', '/favicon.png', '/apple-touch-icon.png'], (req, res) => {
  return res.sendFile(appIconPath);
});

// SECRET が空文字や未設定でも落ちないようにガード
const secret = (process.env.SECRET && String(process.env.SECRET).trim()) ? String(process.env.SECRET).trim() : 'mysecret';

//ストアを作成。最新のversionではストアを作成するにはMongoStore.create()を使用する
const store = MongoStore.create({
  mongoUrl: dburl,
  touchAfter: 24 * 60 * 60, // セッションに変更がなければ無駄に保存しないための期間
  // crypto は必須ではないため、まずは外して起動安定化（必要なら後で戻せる）
  serialize: (session) => JSON.stringify(session),
  unserialize: (data) => {
    const ensureCookie = (sess) => {
      if (!sess || typeof sess !== 'object') return { cookie: {} };
      if (!sess.cookie || typeof sess.cookie !== 'object') sess.cookie = {};
      return sess;
    };

    if (!data) return { cookie: {} };
    if (typeof data !== 'string') return ensureCookie(data);
    try {
      return ensureCookie(JSON.parse(data));
    } catch (err) {
      console.warn('⚠️ Invalid session data detected, dropping session:', err.message);
      return { cookie: {} };
    }
  }
});

//セッションのエラー管理
store.on('error',e => {
    console.log('セッションストアーエラー', e);
});

//セッションの設定　作成したstoreをsessionConfigに設定する
const sessionConfig = {
    store, //セッションのオプションにconnect-mongoを設定する
    secret,
    resave: false,
    saveUninitialized: false,
    //cookieの設定
    cookie: {
	    //cookieの有効期限を設定
	    maxAge: 1000 * 60 * 60 *24 * 7,
	    //JavaScriptからcookieの値を取り除いたりして、悪さが出来ないようにする
        httpOnly: true,
        sameSite: 'lax',
        secure: process.env.NODE_ENV === 'production'
    }
};

app.use(session(sessionConfig));

// Track active service for navigation context.
app.use((req, res, next) => {
  const path = req.path || '';
  if (path.startsWith('/finance') || path.startsWith('/export') || path.startsWith('/asset') || path.startsWith('/matomete')) {
    req.session.activeService = 'finance';
  } else if (path.startsWith('/message')) {
    req.session.activeService = 'message';
  } else if (path.startsWith('/allaboutme') || path.startsWith('/history') || path.startsWith('/relation') || path.startsWith('/resume') || path.startsWith('/myself')) {
    req.session.activeService = 'myself';
  }
  next();
});

// Passport 初期化
app.use(passport.initialize());
app.use(passport.session());

// サイト上部のお知らせ（menu-service の共通管理で登録。menu-service と共有）
const { siteNoticeStore, siteNoticeLocals } = require('./Utils/siteNotices');
app.use(siteNoticeLocals(siteNoticeStore));

// 管理画面で利用する最終アクセス日時を記録する
app.use((req, res, next) => {
  if (req.user?._id) {
    FinanceUser.collection.updateOne(
      { _id: req.user._id },
      { $set: { lastAccessAt: new Date() } }
    ).catch((error) => console.warn('最終アクセス日時の更新に失敗:', error.message));
  }
  next();
});

// ✅ EJS 側で ReferenceError を起こさないため、最低限の locals を先に定義しておく
app.use((req, res, next) => {
  res.locals.currentUser = null;
  res.locals.userGroups = [];
  res.locals.activeGroupId = req.session?.activeGroupId || null;
  res.locals.activeService = req.session?.activeService || 'finance';
  res.locals.services = {
    allaboutme: true,
    finance: true,
    assets: true,
    message: true,
  };
  next();
});

//passport-local-mongooseのメソッドを使える様にする
passport.use(new LocalStrategy(FinanceUser.authenticate()));
passport.serializeUser(FinanceUser.serializeUser());
passport.deserializeUser(FinanceUser.deserializeUser());

// flashメッセージの設定
app.use(flash());


// ✅ setActiveGroup を先に適用（req.user を populate する）
app.use(setActiveGroup);

// Finance 月度入力完了ボタンの表示制御
app.use(async (req, res, next) => {
  res.locals.financeClose = { show: false };
  try {
    if (!req.user || !req.session?.activeGroupId) return next();
    const activeService = req.session?.activeService || 'finance';
    if (activeService !== 'finance') return next();
    const path = req.path || '';
    if (!path.startsWith('/finance') && !path.startsWith('/matomete') && !path.startsWith('/export')) {
      return next();
    }

    const now = new Date();
    const target = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const monthKey = `${target.getFullYear()}-${String(target.getMonth() + 1).padStart(2, '0')}`;
    const monthLabel = `${target.getFullYear()}年${target.getMonth() + 1}月度`;

    const status = await FinanceCloseStatus.findOne({
      user: req.user._id,
      group: req.session.activeGroupId,
      month: monthKey
    }).lean();

    const group = await Group.findById(req.session.activeGroupId).select('financeFiscalStartMonth');
    const fiscalStartMonth = normalizeFiscalStartMonth(group?.financeFiscalStartMonth);
    const yearStartInCalendar = getFiscalYearStartDateInCalendarYear(now, fiscalStartMonth);
    const canShowYearClose = now >= yearStartInCalendar;
    let prevYearMeta = null;
    let yearStatus = null;
    if (canShowYearClose) {
      prevYearMeta = getPreviousFiscalYearMeta(now, fiscalStartMonth);
      yearStatus = await FinanceCloseYearStatus.findOne({
        user: req.user._id,
        group: req.session.activeGroupId,
        year: prevYearMeta.year
      }).lean();
    }

    res.locals.financeClose = {
      show: !(status?.completed),
      monthKey,
      monthLabel,
      yearShow: canShowYearClose && !(yearStatus?.completed),
      yearValue: prevYearMeta?.year,
      yearLabel: prevYearMeta?.yearLabel
    };
  } catch (err) {
    console.error('Finance close locals error:', err);
  }
  next();
});

// Alive自動確認（対象サービス利用時）
app.use(async (req, res, next) => {
  try {
    if (!req.user || !req.session?.activeGroupId) return next();

    const setting = await MessageSetting.findOne({
      user: req.user._id,
      group: req.session.activeGroupId,
      service_enabled: true
    });
    if (!setting) return next();

    const status = await MessageStatus.findOne({ user: req.user._id, group: req.session.activeGroupId });
    const now = new Date();
    if (status?.last_alive_at) {
      const last = new Date(status.last_alive_at);
      if (last.toDateString() === now.toDateString()) return next();
    }

    const updated = await MessageStatus.findOneAndUpdate(
      { user: req.user._id, group: req.session.activeGroupId },
      { last_alive_at: now, last_alive_source: 'service', warning_started_at: null, warning_days_sent: 0, pre_notice_sent_at: null, final_sent_at: null },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    if (req.user.isMail !== false && req.user.email) {
      const sentAt = updated?.last_alive_notice_sent_at ? new Date(updated.last_alive_notice_sent_at) : null;
      if (!sentAt || sentAt.toDateString() !== now.toDateString()) {
        try {
          await sendMail({
            to: req.user.email,
            subject: '【All About me】Alive確認 完了',
            templateName: 'messageAliveConfirmed',
            templateData: {
              name: req.user.displayname || req.user.username
            }
          });
          await MessageStatus.findOneAndUpdate(
            { user: req.user._id, group: req.session.activeGroupId },
            { last_alive_notice_sent_at: now }
          );
        } catch (err) {
          console.error('Alive確認完了メール送信エラー:', err);
        }
      }
    }
    next();
  } catch (err) {
    console.error('Alive自動更新エラー:', err);
    next();
  }
});

// ✅ res.locals の設定（populate 済みの currentUser を信頼して使う）
app.use((req, res, next) => {
    res.locals.success = req.flash('success');
    res.locals.error = req.flash('error');
    res.locals.activeGroupId = req.session.activeGroupId || null;
    res.locals.activeService = req.session?.activeService || 'finance';
    res.locals.currentPath = req.originalUrl || '';

    // currentUser は常に定義（EJS で ReferenceError を防ぐ）
    res.locals.currentUser = req.user || null;
    res.locals.userGroups = (req.user && Array.isArray(req.user.groups)) ? req.user.groups : [];

    // 🔽 利用可能サービス（ナビメニュー出し分け用）
    const baseServices = { allaboutme: true, finance: true, assets: true, message: true };
    const activeGroup = req.user?.groups?.find(group => String(group?._id) === String(req.session?.activeGroupId || ''));
    if (req.user && req.session?.activeGroupId && req.user.servicesByGroup) {
        const gid = req.session.activeGroupId.toString();
        const map = req.user.servicesByGroup;
        const groupServices = typeof map.get === 'function' ? map.get(gid) : map[gid];
        if (groupServices) {
            ['allaboutme', 'finance', 'assets', 'message'].forEach((key) => {
                if (typeof groupServices[key] === 'boolean') {
                    baseServices[key] = groupServices[key];
                }
            });
        }
    }
    res.locals.services = baseServices;
    const selectedServiceKey = res.locals.activeService === 'myself'
      ? 'allaboutme'
      : res.locals.activeService;
    if (baseServices[selectedServiceKey] === false) {
      const fallbackService = ['finance', 'allaboutme', 'message'].find(key => baseServices[key] !== false);
      if (fallbackService) {
        res.locals.activeService = fallbackService === 'allaboutme' ? 'myself' : fallbackService;
        req.session.activeService = res.locals.activeService;
      }
    }
    res.locals.financeQuickMenuItems = req.user
      ? buildQuickMenuItems(req.user.financeQuickMenuItems)
      : [];
    res.locals.financeQuickMenuEnabled = req.user?.financeQuickMenuEnabled !== false;

    next();
});

// メニューを隠すだけでなく、URLを直接指定した場合もグループ別の利用制限を適用する。
app.use((req, res, next) => {
  if (!req.user || !req.session?.activeGroupId) return next();
  const path = req.path || '';
  let requiredService = null;
  if (path.startsWith('/finance') || path.startsWith('/export') || path.startsWith('/matomete')) requiredService = 'finance';
  else if (path.startsWith('/asset')) requiredService = 'assets';
  else if (path.startsWith('/message')) requiredService = 'message';
  else if (path.startsWith('/allaboutme') || path.startsWith('/history') || path.startsWith('/relation') || path.startsWith('/resume') || path.startsWith('/myself')) requiredService = 'allaboutme';
  if (!requiredService || res.locals.services?.[requiredService] !== false) return next();

  if (req.originalUrl.startsWith('/api/') || req.get('accept')?.includes('application/json')) {
    return res.status(403).json({ message: 'このグループではこのサービスを利用できません' });
  }
  req.flash('error', 'このグループではこのサービスを利用できません');
  return res.redirect('/setting');
});

//ページアクセスログミドルウェア
app.use((req, res, next) => {
  const excludedPaths = ['/favicon.ico', '.css', '.js', '.png', '.jpg', '.jpeg', '.svg', '.woff', '.woff2', '.ttf'];
  const skip = excludedPaths.some(ext => req.originalUrl.includes(ext));
  if (!skip) {
    return logPageAccess(req, res, next);
  }
  next();
});

//全リクエストを監視するミドルウェアを追加
app.use((req, res, next) => {
    next();
});

app.use((req, res, next) => {
  res.locals.page = null;
  next();
});

//topページへのアクセス
app.get('/', (req, res) => {
  return res.render('common/top'); // views/common/top.ejsにアクセス
});

//RESTfulなルーティング設定
app.get('/finance', (req, res) => {
    res.render('index', { page: 'index' });
});

//ログイン後の/financeへのルーティング
app.use('/finance', financeRoutes);

//ユーザー登録関連のルート作成
app.use('/', userRoutes);

//iOS Appの認証ルート
app.use('/api/auth', apiAuthRoutes);

app.use('/api/groups', apiGroupsRoutes);
app.use('/api/finance', apiFinanceRoutes);
app.use('/api/support', apiSupportRoutes);
app.use('/api/settings', apiSettingsRoutes);
app.use('/api/matomete', apiMatometeRoutes);
app.use('/api/music', apiMusicRoutes);

app.use('/api', apiCategoryMapping);

//まとめて入力項目関連のルート作成
app.use('/matomete', matometeRoutes);

//グループ作成関連のルート作成
app.use('/group', groupRoutes);

//資産管理関連のルート作成
app.use('/asset', assetRoutes);

//outputへのルート作成
app.use('/export', outputRoutes);

//manageへのルート作成
app.use('/manage', manageRoutes);

//All About meへのルート
app.use('/allaboutme', allaboutmeRoutes);
app.use('/allaboutme', eventcal2Routes);

//my historyへのルート
app.use('/history', historyRoutes);

//myTopへのルート
app.use('/myTop' , myTopRoutes);
//myselfへのルート
app.use('/myself', myselfRoutes);

//サポートページへのルート
app.use('/support', supportRoutes);

//gchatへのルート
app.use('/gchat', gchatRoutes);

//relationへのルート
app.use('/relation', relationRoutes);

// Google Photos 経由のリダイレクトにも対応させる
app.use('/googlePhotos', googlePhotosRouter);

// Google OAuth endpoints
app.use('/auth/google', googlePhotosRouter);

//adminへのルート
app.use('/admin', adminRoutes);
//セキュアノートへのルート
app.use('/secure-note', secureNoteRoutes);
//resumeへのルート
app.use('/resume', resumeRoutes);
//Plannerへのルート
app.use('/planner', plannerRoutes);
// Message へのルート
app.use('/message', messageRoutes);
// OCR関連のルート
app.use('/ocr', ocrRoutes);

// Chrome DevTools の自動アクセス（ログ抑制）
app.get('/.well-known/appspecific/com.chrome.devtools.json', (req, res) => {
  res.status(204).end();
});

app.all('*',(req,res,next) => {
    console.error(`❌ 404 Not Found: ${req.method} ${req.originalUrl}`);
    // res.send('404');
    //エラークラス(ExpressError.js)を使ってハンドリングするやり方
    //nextを呼んでその中にエラーを入れる
    //エラーの時どうするかはエラーハンドラーに任せる事ができる
    next(new ExpressError('ページが見つかりませんでした',404));
});

//ミドルウェアにカスタムのエラーハンドラーを追加する
//エラーハンドラーにエラーが渡ってくることを想定して
app.use((err, req, res, next) => {
  // すでにレスポンスが返っている場合、ここでヘッダ操作すると ERR_HTTP_HEADERS_SENT になる
  if (res.headersSent) return next(err);

  console.error('❌ Error handler:', err);
  const { statusCode = 500 } = err;
  if (statusCode >= 500) {
    recordServerEvent({ kind: 'error', name: 'リクエスト処理エラー', status: 'failure', error: err, req });
  }
  res.status(statusCode).render('error', { err, showStack: process.env.NODE_ENV !== 'production' });
});

//ポートの設定
const port = process.env.PORT || 3000;

app.listen(port, () => {
    console.log(`ポート${port}でリクエスト待受中....`);
  });
