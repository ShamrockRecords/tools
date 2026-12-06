var express = require('express');
var https = require('https');
const crypto = require('crypto');
const {
  AdminAuthConfigurationError,
} = require('../modules/auth/admin_credentials');
const adminPasswordText = require('../locales/ja.json').adminPassword;
const { createMemoryRateLimiter } = require('../modules/auth/memory_rate_limiter');
const { auditAdminAuth, auditAttemptID, beginAdminAuthAttempt } = require('../modules/auth/admin_auth_audit');
const mojidasAdminUserStore = require('../modules/auth/mojidas_admin_user_store');
const mojidasPaidBalanceStore = require('../modules/billing/mojidas_paid_balance_store');
const mojidasCorporateInvoiceStore = require('../modules/billing/mojidas_corporate_invoice_store');
const corporateInvoiceText = require('../locales/ja.json').corporateInvoiceHistory;
const { validMonth } = require('../modules/billing/mojidas_daily_usage_report');
const mojidasVersionStore = require('../modules/mojidas_version_store');
const mojidasBroadcastService = require('../modules/email/mojidas_broadcast_service');

var router = express.Router();

const LEGACY_FIREBASE_COOKIE_NAME = 'sessionCookie';
const { IDLE_MS: SESSION_DURATION_MS, CODE_MS } = require('../modules/auth/admin_second_factor');
const { SendGridMailer } = require('../modules/email/sendgrid_mailer');
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_RECIPIENTS = 1500;
const SENDGRID_BATCH_SIZE = 500;
const MOJIDAS_USER_PAGE_SIZE = 20;
const adminLoginRateLimit = createMemoryRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyPrefix: 'server-admin-login',
  async onLimit(req, res, retryAfterSeconds) {
    await auditAdminAuth(req, 'rate_limited', 'attempt_limit');
    req.session.adminError = `ログイン試行回数が多すぎます。約${Math.ceil(retryAfterSeconds / 60)}分後にお試しください。`;
    return res.redirect('/admin');
  },
});

function regenerateSession(req) {
  return new Promise((resolve, reject) => {
    req.session.regenerate((error) => (error ? reject(error) : resolve()));
  });
}

function destroySession(req) {
  return new Promise((resolve, reject) => {
    req.session.destroy((error) => (error ? reject(error) : resolve()));
  });
}

async function getSessionUser(req) {
  return req.session && req.session.adminUser
    ? req.session.adminUser
    : null;
}

async function resolveUserRecord(sessionUser) {
  if (!sessionUser) {
    return null;
  }

  return {
    email: sessionUser.email,
    uid: 'server-admin',
    metadata: {
      lastSignInTime: sessionUser.signedInAt,
    },
  };
}

async function createAdminSession(adminUser, req, res) {
  await regenerateSession(req);
  req.session.adminUser = {
    email: adminUser.email,
    credentialVersion: adminUser.credentialVersion,
    signedInAt: new Date().toISOString(),
    secondFactorVerified: true,
    auditAttemptID: auditAttemptID(req),
    lastAccessAt: req.app.locals.adminAuthNow ? req.app.locals.adminAuthNow() : Date.now(),
  };
  req.session.cookie.maxAge = SESSION_DURATION_MS;
  res.clearCookie(LEGACY_FIREBASE_COOKIE_NAME);
  // 認証コードの確認と、ログイン済みセッションの保存成功を区別する。
  await new Promise((resolve, reject) => req.session.save(error => error ? reject(error) : resolve()));
}

async function ensureAdmin(req, res, next) {
  try {
    const sessionUser = await getSessionUser(req);

    if (!sessionUser) {
      req.session.adminError = 'ログインしてください。';
      return res.redirect('/admin');
    }

    req.adminUser = sessionUser;
    return next();
  } catch (error) {
    return next(error);
  }
}

function getMojidasAdminUserStore(req) {
  return req.app.locals.mojidasAdminUserStore || mojidasAdminUserStore;
}

function getMojidasPaidBalanceStore(req) {
  return req.app.locals.mojidasPaidBalanceStore || mojidasPaidBalanceStore;
}

function getMojidasVersionStore(req) {
  return req.app.locals.mojidasVersionStore || mojidasVersionStore;
}

function consumeAdminFlash(req) {
  const flash = req.session.adminFlash || null;
  delete req.session.adminFlash;
  return flash;
}

function ensureAdminCSRFToken(req) {
  if (!req.session.adminCSRFToken) {
    req.session.adminCSRFToken = crypto.randomBytes(32).toString('hex');
  }
  return req.session.adminCSRFToken;
}

function hasValidAdminCSRFToken(req) {
  const expected = req.session.adminCSRFToken;
  const actual = typeof req.body.csrfToken === 'string' ? req.body.csrfToken : '';
  if (!expected) return false;
  const left = Buffer.from(expected), right = Buffer.from(actual);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function normalizeAdminPage(value) {
  const page = Number.parseInt(value, 10);
  return Number.isSafeInteger(page) && page > 0 ? page : 1;
}

function formatAdminDate(value) {
  if (!value) return '情報なし';
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? '情報なし'
    : new Intl.DateTimeFormat('ja-JP', {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: 'Asia/Tokyo',
    }).format(date);
}

function getSendGridConfig() {
  const apiKey = process.env.SENDGRID_API_KEY;
  const fromEmail = (process.env.SENDGRID_FROM_EMAIL || '').trim();

  if (!apiKey || !fromEmail) {
    throw new Error('SendGridの設定が不足しています（SENDGRID_API_KEY / SENDGRID_FROM_EMAIL）。');
  }

  return { apiKey, fromEmail };
}

function sendGridRequest({ recipients, subject, body, apiKey, fromEmail }) {
  const payload = JSON.stringify({
    personalizations: recipients.map((email) => ({
      to: [{ email }],
    })),
    from: { email: fromEmail },
    subject,
    content: [
      { type: 'text/plain', value: body },
    ],
  });

  const options = {
    hostname: 'api.sendgrid.com',
    path: '/v3/mail/send',
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload),
    },
  };

  return new Promise((resolve, reject) => {
    const request = https.request(options, (response) => {
      let bodyText = '';

      response.on('data', (chunk) => {
        bodyText += chunk;
      });

      response.on('end', () => {
        if (response.statusCode >= 200 && response.statusCode < 300) {
          resolve();
        } else {
          reject(
            new Error(
              `SendGrid API error (${response.statusCode}): ${bodyText || response.statusMessage}`
            )
          );
        }
      });
    });

    request.on('error', (error) => reject(error));

    request.write(payload);
    request.end();
  });
}

async function sendBulkMail({ recipients, subject, body, apiKey, fromEmail }) {
  // 送信元への控えは、入力済みの宛先やバッチ数によらず配信全体で1通にする。
  const deliveryRecipients = recipients.filter(
    (email) => email.toLowerCase() !== fromEmail.toLowerCase()
  );
  deliveryRecipients.push(fromEmail);

  for (let i = 0; i < deliveryRecipients.length; i += SENDGRID_BATCH_SIZE) {
    const batch = deliveryRecipients.slice(i, i + SENDGRID_BATCH_SIZE);
    await sendGridRequest({ recipients: batch, subject, body, apiKey, fromEmail });
  }
}

router.get('/', async function (req, res, next) {
  try {
    const sessionUser = await getSessionUser(req);

    if (!sessionUser) {
      const message = req.session.adminError || null;
      delete req.session.adminError;

      return res.render('admin/login', {
        error: message,
        pending: req.session.adminPending || null,
      });
    }

    const userRecord = await resolveUserRecord(sessionUser);

    return res.render('admin/dashboard', {
      user: userRecord,
    });
  } catch (error) {
    return next(error);
  }
});

function passwordPage(req, res, { error = null, completed = false, status = 200 } = {}) {
  res.set('Cache-Control', 'no-store');
  res.set('Referrer-Policy', 'no-referrer');
  res.set('Content-Security-Policy', "default-src 'none'; style-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
  return res.status(status).render('admin/password', {
    text: adminPasswordText, error, completed, csrfToken: completed ? null : ensureAdminCSRFToken(req),
  });
}

const passwordChangeLimit = createMemoryRateLimiter({ windowMs: 15 * 60 * 1000, max: 10,
  keyPrefix: 'server-admin-password-change', async onLimit(req, res) {
    await auditAdminAuth(req, 'rate_limited', 'attempt_limit');
    return passwordPage(req, res, { error: adminPasswordText.rateLimited, status: 429 });
  },
});

router.get('/password', ensureAdmin, (req, res) => passwordPage(req, res));
router.post('/password', ensureAdmin, passwordChangeLimit, async (req, res) => {
  if (!hasValidAdminCSRFToken(req)) {
    await auditAdminAuth(req, 'password_change_rejected', 'csrf_rejected');
    return passwordPage(req, res, { error: adminPasswordText.csrfError, status: 403 });
  }
  const { currentPassword, newPassword, confirmation } = req.body;
  if (typeof newPassword !== 'string' || newPassword.length < 8 || newPassword.length > 1024
    || typeof currentPassword !== 'string' || currentPassword.length > 1024 || newPassword !== confirmation) {
    await auditAdminAuth(req, 'password_change_rejected', 'invalid_password');
    return passwordPage(req, res, { error: adminPasswordText.validationError, status: 400 });
  }
  auditAttemptID(req);
  try {
    await req.app.locals.adminCredentialStore.changePassword({ email: req.adminUser.email,
      credentialVersion: req.adminUser.credentialVersion, currentPassword, newPassword });
  } catch (error) {
    const invalid = ['WRONG_ADMIN_PASSWORD', 'UNCHANGED_ADMIN_PASSWORD', 'INVALID_ADMIN_PASSWORD'].includes(error.code);
    const stale = error.code === 'STALE_ADMIN_CREDENTIALS';
    await auditAdminAuth(req, invalid || stale ? 'password_change_rejected' : 'password_change_failed',
      stale ? 'credentials_changed' : invalid ? 'invalid_password' : 'internal_error');
    return passwordPage(req, res, { status: stale ? 409 : invalid ? 400 : 503,
      error: stale ? adminPasswordText.staleError : invalid ? adminPasswordText.passwordError : adminPasswordText.saveError });
  }
  await auditAdminAuth(req, 'password_changed');
  // 保存済みの世代で全管理者セッションと認証待ちを無効化する。破棄失敗時も復活しない。
  delete req.session.adminUser;
  delete req.session.adminPending;
  try { await destroySession(req); } catch (_) { await auditAdminAuth(req, 'logout_failed', 'session_error'); }
  res.clearCookie('connect.sid', { path: '/' });
  res.clearCookie(LEGACY_FIREBASE_COOKIE_NAME, { path: '/' });
  return passwordPage(req, res, { completed: true });
});

// Mojidas関連機能の入口。表示だけでは各機能の取得・更新処理を呼ばない。
router.get('/mojidas', ensureAdmin, function (req, res) {
  return res.render('admin/mojidas', { corporateInvoiceText });
});

router.get('/mojidas-invoices', ensureAdmin, async function (req, res, next) {
  res.set('Cache-Control', 'no-store');
  res.set('Referrer-Policy', 'no-referrer');
  try {
    let invoices = [], error = null;
    try { invoices = await (req.app.locals.mojidasCorporateInvoiceStore || mojidasCorporateInvoiceStore).listIssued(); }
    catch (_) { error = corporateInvoiceText.error; }
    return res.status(error ? 503 : 200).render('admin/mojidas-invoices', {
      user: await resolveUserRecord(req.adminUser), invoices, error, text: corporateInvoiceText,
      formatDate: value => value === null ? '—' : formatAdminDate(value),
      formatJPY: value => `${value.toLocaleString('ja-JP')}円`,
    });
  } catch (error) { return next(error); }
});

const broadcastStatusLabels = {
  preparing: '宛先を準備中', preparation_failed: '宛先取得失敗', draft: '送信前の確認待ち',
  expired: '確認期限切れ', sending: '送信処理中', completed: '送信処理完了', attention: '送信結果の確認が必要',
};
function getBroadcastService(req) { return req.app.locals.mojidasBroadcastService || mojidasBroadcastService; }
async function renderBroadcast(req, res, { job = null, form = {}, error = null, status = 200 } = {}) {
  return res.status(status).render('admin/mojidas-mail', {
    job, form, error, user: await resolveUserRecord(req.adminUser),
    history: job ? [] : await getBroadcastService(req).listRecent(),
    csrfToken: ensureAdminCSRFToken(req), flash: consumeAdminFlash(req),
    formatDate: formatAdminDate, statusLabels: broadcastStatusLabels,
  });
}
router.get('/mojidas-mail', ensureAdmin, async (req, res, next) => {
  try { return await renderBroadcast(req, res); } catch (error) { return next(error); }
});
router.post('/mojidas-mail/prepare', ensureAdmin, async (req, res, next) => {
  if (!hasValidAdminCSRFToken(req)) return res.status(403).send('画面の有効期限が切れました。再読込してください。');
  const form = { subject: typeof req.body.subject === 'string' ? req.body.subject : '',
    body: typeof req.body.body === 'string' ? req.body.body : '' };
  try {
    const job = await getBroadcastService(req).prepare({ ...form, adminEmail: req.adminUser.email });
    return res.redirect(303, `/admin/mojidas-mail/${job.id}`);
  } catch (error) {
    try {
      return await renderBroadcast(req, res, { form, status: 400,
        error: ['INVALID_BROADCAST', 'ACCOUNT_DELETION_NOT_CONFIGURED'].includes(error.code) ? error.message : '宛先の取得に失敗しました。まだ送信していません。件名と本文を保持しています。' });
    } catch (renderError) { return next(renderError); }
  }
});
router.get('/mojidas-mail/:id/edit', ensureAdmin, async (req, res, next) => {
  try {
    const job = await getBroadcastService(req).get(req.params.id);
    return await renderBroadcast(req, res, { form: { subject: job.subject, body: job.body } });
  } catch (error) {
    if (error.code === 'BROADCAST_NOT_FOUND') return res.status(404).send(error.message);
    return next(error);
  }
});
router.get('/mojidas-mail/:id', ensureAdmin, async (req, res, next) => {
  try { return await renderBroadcast(req, res, { job: await getBroadcastService(req).get(req.params.id) }); }
  catch (error) {
    if (error.code === 'BROADCAST_NOT_FOUND') return res.status(404).send(error.message);
    return next(error);
  }
});
router.post('/mojidas-mail/:id/send', ensureAdmin, async (req, res, next) => {
  if (!hasValidAdminCSRFToken(req)) return res.status(403).send('画面の有効期限が切れました。再読込してください。');
  try {
    await getBroadcastService(req).start(req.params.id, req.adminUser.email);
    return res.redirect(303, `/admin/mojidas-mail/${req.params.id}`);
  } catch (error) {
    if (['SENDGRID_NOT_CONFIGURED', 'BROADCAST_EXPIRED'].includes(error.code)) {
      req.session.adminFlash = { type: 'danger', message: error.message };
      return res.redirect(303, `/admin/mojidas-mail/${req.params.id}`);
    }
    if (error.code === 'BROADCAST_NOT_FOUND') return res.status(404).send(error.message);
    return next(error);
  }
});

router.get('/bulk-mail', ensureAdmin, async function (req, res, next) {
  try {
    const userRecord = await resolveUserRecord(req.adminUser);

    return res.render('admin/bulk-mail', {
      user: userRecord,
      flash: null,
      csrfToken: ensureAdminCSRFToken(req),
      form: { recipients: '', subject: '', body: '' },
    });
  } catch (error) {
    return next(error);
  }
});

router.get('/mojidas-users', ensureAdmin, async function (req, res, next) {
  try {
    const page = normalizeAdminPage(req.query.page);
    const result = await getMojidasAdminUserStore(req).listUsers({
      page,
      pageSize: MOJIDAS_USER_PAGE_SIZE,
    });
    if (result.page !== page) {
      return res.redirect(`/admin/mojidas-users?page=${result.page}`);
    }

    return res.render('admin/mojidas-users', {
      user: await resolveUserRecord(req.adminUser),
      users: result.users,
      createOperationID: () => crypto.randomUUID(),
      formatCreditTime: formatAdminCreditTime,
      page,
      pagination: result,
      statistics: result.statistics,
      csrfToken: ensureAdminCSRFToken(req),
      flash: consumeAdminFlash(req),
      formatDate: formatAdminDate,
    });
  } catch (error) {
    return next(error);
  }
});

router.get('/mojidas-usage', ensureAdmin, async function (req, res, next) {
  const month = req.query.month === undefined
    ? new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 7) : req.query.month;
  if (!validMonth(month)) return res.status(400).send('対象月はYYYY-MM形式で指定してください。');
  try {
    return res.render('admin/mojidas-usage', {
      user: await resolveUserRecord(req.adminUser),
      report: await getMojidasPaidBalanceStore(req).getDailyReport(month),
      formatDate: formatAdminDate,
      formatHours: value => (value / 3600000).toLocaleString('ja-JP', { minimumFractionDigits: 3, maximumFractionDigits: 3 }),
    });
  } catch (error) { return next(error); }
});

router.get('/mojidas-paid-balance', ensureAdmin, async function (req, res, next) {
  try {
    return res.render('admin/mojidas-paid-balance', {
      user: await resolveUserRecord(req.adminUser),
      report: await getMojidasPaidBalanceStore(req).getReport(),
      formatMonthlyDuration(milliseconds) {
        const seconds = Math.floor(milliseconds / 1000);
        return `${Math.floor(seconds / 3600).toLocaleString('ja-JP')}時間${Math.floor(seconds / 60) % 60}分${seconds % 60}秒`;
      },
      formatDate: formatAdminDate,
      formatJPY(value, maximumFractionDigits = 0) {
        return new Intl.NumberFormat('ja-JP', {
          style: 'currency',
          currency: 'JPY',
          maximumFractionDigits,
        }).format(value);
      },
      formatDuration(milliseconds) {
        const totalMinutes = Math.floor((Number(milliseconds) || 0) / 60000);
        const hours = Math.floor(totalMinutes / 60);
        const minutes = totalMinutes % 60;
        return hours > 0 ? `${hours.toLocaleString('ja-JP')}時間${minutes}分` : `${minutes}分`;
      },
    });
  } catch (error) {
    return next(error);
  }
});

router.get('/mojidas-versions', ensureAdmin, async function (req, res, next) {
  try {
    const versions = await getMojidasVersionStore(req).getVersions();
    const form = req.session.mojidasVersionForm || {
      macOSVersion: versions.macOSVersion,
      windowsVersion: versions.windowsVersion,
      macOSMessage: versions.macOSMessage,
      windowsMessage: versions.windowsMessage,
    };
    delete req.session.mojidasVersionForm;

    return res.render('admin/mojidas-versions', {
      user: await resolveUserRecord(req.adminUser),
      form,
      updatedAt: versions.updatedAt,
      csrfToken: ensureAdminCSRFToken(req),
      flash: consumeAdminFlash(req),
      formatDate: formatAdminDate,
    });
  } catch (error) {
    return next(error);
  }
});

router.post('/mojidas-versions', ensureAdmin, async function (req, res, next) {
  if (!hasValidAdminCSRFToken(req)) {
    req.session.adminFlash = {
      type: 'danger',
      message: '画面の有効期限が切れました。もう一度操作してください。',
    };
    return res.redirect(303, '/admin/mojidas-versions');
  }

  const form = {
    macOSVersion: typeof req.body.macOSVersion === 'string' ? req.body.macOSVersion.trim() : '',
    macOSMessage: req.body.macOSMessage,
    windowsMessage: req.body.windowsMessage,
    windowsVersion: typeof req.body.windowsVersion === 'string'
      ? req.body.windowsVersion.trim()
      : '',
  };

  try {
    await getMojidasVersionStore(req).setVersions(form);
    req.session.adminFlash = {
      type: 'success',
      message: 'Mojidasの公開バージョンと変更内容を更新しました。',
    };
    return res.redirect(303, '/admin/mojidas-versions');
  } catch (error) {
    if (error && ['INVALID_VERSION', 'INVALID_MESSAGE'].includes(error.code)) {
      req.session.mojidasVersionForm = form;
      req.session.adminFlash = { type: 'danger', message: error.message };
      return res.redirect(303, '/admin/mojidas-versions');
    }
    return next(error);
  }
});

function formatAdminCreditTime(milliseconds) {
  const seconds = Math.floor(Math.max(0, milliseconds) / 1000);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(value => String(value).padStart(2, '0')).join(':');
}

router.post('/mojidas-users/:uid/promotional-hours', ensureAdmin, async function (req, res, next) {
  const redirectPath = `/admin/mojidas-users?page=${normalizeAdminPage(req.body.page)}`;
  if (!hasValidAdminCSRFToken(req)) {
    req.session.adminFlash = { type: 'danger', message: '画面の有効期限が切れました。もう一度操作してください。' };
    return res.redirect(303, redirectPath);
  }
  try {
    await getMojidasAdminUserStore(req).addPromotionalHours({
      uid: req.params.uid, hours: req.body.hours, operationID: req.body.operationID,
      adminEmail: req.adminUser.email, reason: req.body.reason,
    });
    req.session.adminFlash = { type: 'success', message: `無償提供時間に${Number(req.body.hours).toLocaleString('ja-JP')}時間を追加しました。` };
    return res.redirect(303, redirectPath);
  } catch (error) {
    if (['INVALID_ADMIN_CREDIT', 'IDEMPOTENCY_CONFLICT', 'auth/user-not-found'].includes(error.code)) {
      req.session.adminFlash = { type: 'danger', message: error.code === 'auth/user-not-found' ? '対象のユーザーが見つかりません。' : error.message };
      return res.redirect(303, redirectPath);
    }
    return next(error);
  }
});

router.post('/mojidas-users/:uid/invited-unlimited', ensureAdmin, async function (req, res, next) {
  const page = normalizeAdminPage(req.body.page);
  const redirectPath = `/admin/mojidas-users?page=${page}`;
  if (!hasValidAdminCSRFToken(req)) {
    req.session.adminFlash = {
      type: 'danger',
      message: '画面の有効期限が切れました。もう一度操作してください。',
    };
    return res.redirect(303, redirectPath);
  }

  const uid = typeof req.params.uid === 'string' ? req.params.uid.trim() : '';
  if (!uid || uid.length > 128) {
    req.session.adminFlash = { type: 'danger', message: 'ユーザーIDが正しくありません。' };
    return res.redirect(303, redirectPath);
  }

  const enabled = req.body.enabled === 'true';
  try {
    await getMojidasAdminUserStore(req).setInvitedUnlimited({ uid, enabled });
    req.session.adminFlash = {
      type: 'success',
      message: enabled
        ? '招待ユーザーとして時間無制限に設定しました。'
        : '招待ユーザー設定を解除しました。',
    };
    return res.redirect(303, redirectPath);
  } catch (error) {
    return next(error);
  }
});

router.post('/login', beginAdminAuthAttempt, adminLoginRateLimit, async function (req, res) {
  const email = typeof req.body.email === 'string' ? req.body.email.trim() : '';
  const password = typeof req.body.password === 'string' ? req.body.password : '';

  if (!email || !password) {
    await auditAdminAuth(req, 'password_rejected', 'missing_credentials');
    req.session.adminError = 'メールアドレスとパスワードを入力してください。';
    return res.redirect('/admin');
  }

  try {
    const adminUser = await req.app.locals.adminCredentialStore.verify(email, password);
    if (!adminUser) {
      await auditAdminAuth(req, 'password_rejected', 'invalid_credentials');
      req.session.adminError = 'メールアドレスまたはパスワードが正しくありません。';
      return res.redirect('/admin');
    }
    await auditAdminAuth(req, 'password_verified');

    if (req.session.adminPending) await req.app.locals.adminChallengeStore.remove(req.session.adminPending.id);
    await regenerateSession(req);
    res.clearCookie(LEGACY_FIREBASE_COOKIE_NAME);
    const store = req.app.locals.adminChallengeStore;
    const challenge = await store.create(adminUser.email, adminUser.credentialVersion);
    try {
      const mailer = req.app.locals.adminLoginMailer || new SendGridMailer();
      await mailer.send({ to: adminUser.email, subject: '管理ログインの認証コード',
        text: `管理ログインの認証コードは ${challenge.code} です。\n\n有効期限は10分です。心当たりがない場合は、このメールを破棄してください。`,
      });
      await auditAdminAuth(req, 'code_sent');
    } catch (error) {
      await auditAdminAuth(req, 'code_send_failed', 'mail_error');
      await store.remove(challenge.id);
      throw error;
    }
    req.session.adminPending = {
      id: challenge.id, csrf: crypto.randomBytes(32).toString('hex'), auditAttemptID: auditAttemptID(req),
    };
    req.session.cookie.maxAge = CODE_MS;
    return res.redirect('/admin');
  } catch (error) {
    await auditAdminAuth(req, 'login_failed', error instanceof AdminAuthConfigurationError
      ? 'configuration_error' : 'internal_error');
    req.session.adminError = error instanceof AdminAuthConfigurationError
      ? '管理者ログインのサーバー設定が完了していません。'
      : 'ログインに失敗しました。';
    return res.redirect('/admin');
  }
});

router.post('/verify-code', adminLoginRateLimit, async function (req, res) {
  const pending = req.session.adminPending;
  if (!pending || typeof req.body.csrf !== 'string' || req.body.csrf !== pending.csrf) {
    await auditAdminAuth(req, 'code_rejected', pending ? 'csrf_rejected' : 'challenge_missing');
    return res.status(403).send('認証画面を開き直してください。');
  }
  // セッションIDを再生成しても、認証前後の記録は同じ試行IDで追える。
  auditAttemptID(req);
  try {
    const user = await req.app.locals.adminChallengeStore.consume(pending.id, String(req.body.code || ''));
    if (!user) {
      await auditAdminAuth(req, 'code_rejected', 'invalid_expired_or_exhausted_code');
      req.session.adminError = '認証コードが正しくないか、有効期限または入力回数の上限を超えています。';
      return res.redirect('/admin');
    }
    await auditAdminAuth(req, 'code_verified');
    if (!await req.app.locals.adminCredentialStore.isCurrent(user)) {
      delete req.session.adminPending;
      req.session.adminError = 'パスワードが変更されました。もう一度ログインしてください。';
      await auditAdminAuth(req, 'login_failed', 'credentials_changed');
      return res.redirect('/admin');
    }
    await createAdminSession(user, req, res);
    await auditAdminAuth(req, 'login_succeeded');
    return res.redirect('/admin');
  } catch (error) {
    await auditAdminAuth(req, 'login_failed', 'session_error');
    req.session.adminError = '認証に失敗しました。もう一度ログインしてください。';
    delete req.session.adminPending;
    delete req.session.adminUser;
    return res.redirect('/admin');
  }
});

router.post('/cancel-code', async function (req, res, next) {
  const pending = req.session.adminPending;
  if (!pending || req.body.csrf !== pending.csrf) {
    await auditAdminAuth(req, 'challenge_cancel_failed', pending ? 'csrf_rejected' : 'challenge_missing');
    return res.sendStatus(403);
  }
  auditAttemptID(req);
  try {
    await req.app.locals.adminChallengeStore.remove(pending.id);
    delete req.session.adminPending;
    await auditAdminAuth(req, 'challenge_cancelled');
    return res.redirect('/admin');
  } catch (error) {
    await auditAdminAuth(req, 'challenge_cancel_failed', 'internal_error');
    return next(error);
  }
});

router.post('/bulk-mail', ensureAdmin, async function (req, res) {
  if (!hasValidAdminCSRFToken(req)) return res.status(403).json({ success: false, message: '画面を開き直してください。' });
  if (['recipients', 'subject', 'body'].some(key => typeof req.body[key] !== 'string')) return res.status(400).json({ success: false, message: '入力形式が正しくありません。' });
  const recipientsRaw = req.body.recipients;
  const subject = req.body.subject.trim();
  const body = req.body.body.trim();

  const parsedRecipients = recipientsRaw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (!parsedRecipients.length) {
    return res.status(400).json({
      success: false,
      message: '送信先メールアドレスを1件以上入力してください。',
    });
  }
  
  const invalidEmails = [];
  const duplicates = [];
  const recipients = [];
  const seen = new Set();

  for (const email of parsedRecipients) {
    if (!EMAIL_REGEX.test(email)) {
      invalidEmails.push(email);
      continue;
    }

    if (seen.has(email)) {
      duplicates.push(email);
      continue;
    }

    seen.add(email);
    recipients.push(email);
  }

  if (!recipients.length) {
    return res.status(400).json({
      success: false,
      message: '有効なメールアドレスがありません。',
    });
  }

  if (recipients.length > MAX_RECIPIENTS) {
    return res.status(400).json({
      success: false,
      message: `送信先は最大${MAX_RECIPIENTS}件までです。（現在: ${recipients.length}件）`,
    });
  }

  if (invalidEmails.length) {
    return res.status(400).json({
      success: false,
      message: `メールアドレスの形式が正しくありません: ${invalidEmails.join(', ')}`,
    });
  }

  if (!subject) {
    return res.status(400).json({
      success: false,
      message: '件名を入力してください。',
    });
  }

  if (!body) {
    return res.status(400).json({
      success: false,
      message: '本文を入力してください。',
    });
  }

  try {
    const { apiKey, fromEmail } = getSendGridConfig();

    await sendBulkMail({
      recipients,
      subject,
      body,
      apiKey,
      fromEmail,
    });

    return res.json({
      success: true,
      message: `${recipients.length}件のメール送信を開始しました${duplicates.length ? `（重複 ${duplicates.length}件を除外）` : ''}。`,
    });
  } catch (error) {
    console.error('[SendGrid] bulk-mail failed:', error);
    return res.status(500).json({
      success: false,
      message: error.message || 'メール送信に失敗しました。',
    });
  }
});

router.post('/logout', async function (req, res) {
  const wasLoggedIn = Boolean(req.session.adminUser);
  auditAttemptID(req);
  try {
    await destroySession(req);
  } catch (error) {
    await auditAdminAuth(req, 'logout_failed', 'session_error');
    return res.status(500).json({ result: false });
  }
  await auditAdminAuth(req, 'logout_succeeded', wasLoggedIn ? undefined : 'not_logged_in');

  res.clearCookie('connect.sid');
  res.clearCookie(LEGACY_FIREBASE_COOKIE_NAME);
  return res.json({ result: true });
});

module.exports = router;
