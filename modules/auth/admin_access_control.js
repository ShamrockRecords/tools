const crypto = require('crypto');
const { auditAdminAuth } = require('./admin_auth_audit');

// ユーザーの依頼により通常ログインを復旧。署名世代は維持し、旧Cookieは復活させない。
const ADMIN_ACCESS_SUSPENDED = false;
// 再開時にも戻さない。停止前のCookie・認証コード入力待ちを復活させないための世代。
const ADMIN_SESSION_VERSION = 'admin-session-2026-12-06-v1';

function adminSessionSecret(secret) {
  const derive = value => crypto.createHmac('sha256', value)
    .update(ADMIN_SESSION_VERSION).digest('hex');
  return Array.isArray(secret) ? secret.map(derive) : derive(secret);
}

function blockSuspendedAdminAccess(req, res, next) {
  // 従来の認証機能の回帰テストだけが利用する。本番ではこの指定を無視する。
  const testEnabled = process.env.NODE_ENV === 'test' && req.app.locals.adminAccessTestEnabled === true;
  if (!ADMIN_ACCESS_SUSPENDED || testEnabled) return next();
  void auditAdminAuth(req, 'access_suspended', 'emergency_shutdown');
  res.set('Cache-Control', 'no-store');
  res.clearCookie('connect.sid', { path: '/' });
  res.clearCookie('sessionCookie', { path: '/' });
  return res.status(503).type('text').send('管理者機能を一時停止しています。現在はログインできません。');
}

module.exports = { adminSessionSecret, blockSuspendedAdminAccess };
