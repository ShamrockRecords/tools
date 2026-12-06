const assert = require('assert');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const { createWebSessions } = require('../modules/auth/web_sessions');
const { PersistentSessionStore } = require('../modules/auth/persistent_session_store');
const { adminSessionSecret, blockSuspendedAdminAccess } = require('../modules/auth/admin_access_control');
const { AdminAuthAudit } = require('../modules/auth/admin_auth_audit');
const { request, listen } = require('./partner_http_helper');

process.env.NODE_ENV = 'test';
process.env.ROOT_URL = 'http://localhost:3000';
process.env.FIREBASE_ADMIN_CREDENTIALS = '';
process.env.SENDGRID_API_KEY = '';
process.env.ADMIN_EMAIL = 'fixture@example.invalid';
process.env.SESSION_SECRET = 'isolated-containment-test-secret';
process.env.LINE_CHANNEL_ACCESS_TOKEN = 'fixture-no-network';
process.env.LINE_KYODOSHI_CHANNEL_ACCESS_TOKEN = 'fixture-no-network';
const app = require('../app');

async function blockedRoutes() {
  let sideEffects = 0, sessionReads = 0;
  const logs = [];
  app.locals.adminAuthAudit = new AdminAuthAudit({ log: row => logs.push(row) });
  app.locals.adminLoginMailer = { async send() { sideEffects++; } };
  app.locals.adminChallengeStore = { async consume() { sideEffects++; }, async create() { sideEffects++; } };
  app.locals.udtalkWordAccountClaimStore = { async sendRecovery() { sideEffects++; } };
  const originalGet = session.MemoryStore.prototype.get;
  session.MemoryStore.prototype.get = function(...args) { sessionReads++; return originalGet.apply(this, args); };
  const signed = 'fixture-session.' + crypto.createHmac('sha256', adminSessionSecret(process.env.SESSION_SECRET))
    .update('fixture-session').digest('base64').replace(/=+$/, '');
  const validCookie = 'connect.sid=' + encodeURIComponent('s:' + signed);
  const server = await listen(app);
  try {
    const paths = ['/admin', '/admin/', '/ADMIN/login', '/admin/login', '/admin/verify-code',
      '/admin/cancel-code', '/admin/logout', '/admin/mojidas-mail', '/admin/mojidas-partners',
      '/admin/udtalk-word-account-claims', '/admin/udtalk-word-account-claims/' + 'a'.repeat(64) + '/recovery-email',
      '/youyaku', '/youyaku/data', '/line/debug', '/lineKyodoshi/debug'];
    for (const path of paths) {
      for (const method of ['GET', 'POST']) {
        const result = await request(server, path, { method,
          cookie: validCookie + '; sessionCookie=fixture-legacy-cookie',
          body: { password: 'PRIVATE_PASSWORD', code: '123456', adminAccessTestEnabled: true },
          headers: { 'X-Admin-Access-Test-Enabled': 'true' } });
        assert.equal(result.status, 503, path);
        assert(result.text.includes('管理者機能を一時停止'));
        assert.equal(result.headers['cache-control'], 'no-store');
        assert(result.headers['set-cookie'].some(value => value.startsWith('connect.sid=;')));
        assert(result.headers['set-cookie'].some(value => value.startsWith('sessionCookie=;')));
      }
    }
    assert.equal(sideEffects, 0, '認証・認証コード・復旧メール処理へ到達しない');
    assert.equal(sessionReads, 0, 'DBセッション読込より先に拒否する');
    assert.equal(logs.length, paths.length * 2);
    assert(logs.every(row => row.event === 'access_suspended' && row.reason === 'emergency_shutdown'));
    assert(!JSON.stringify(logs).includes('PRIVATE_PASSWORD'));
    // 管理者以外の公開ページは停止対象にしない。
    for (const path of ['/udtalk/word-account-claim', '/partners', '/corporate']) {
      assert.equal((await request(server, path)).status, 200, path);
    }
    // 本番ではテスト用指定を有効にしても停止が維持される。
    process.env.NODE_ENV = 'production';
    let next = false, status;
    blockSuspendedAdminAccess({ app: { locals: { adminAccessTestEnabled: true } } },
      { set() {}, clearCookie() {}, status(value) { status = value; return this; }, type() { return this; }, send() {} },
      () => { next = true; });
    assert.equal(status, 503); assert(!next);
  } finally {
    process.env.NODE_ENV = 'test';
    session.MemoryStore.prototype.get = originalGet;
    await new Promise(resolve => server.close(resolve));
  }
}

async function cookieRevocation() {
  const records = new Map();
  const firestoreProvider = () => ({ collection(path) { return { doc(id) {
    const key = path + '/' + id;
    return {
      async get() { return { exists: records.has(key), data: () => records.get(key) }; },
      async set(value) { records.set(key, structuredClone(value)); },
      async delete() { records.delete(key); },
    };
  } }; } });
  const secret = 'fixture-original-cookie-secret';
  const options = { secret, resave: false, saveUninitialized: false, cookie: { maxAge: 600000 } };
  const legacy = () => {
    const middlewares = {};
    for (const scope of ['admin', 'partner', 'corporate']) {
      middlewares[scope] = session({ ...options,
        ...(scope === 'admin' ? {} : { name: `mojidas.${scope}.sid`, cookie: { ...options.cookie, path: scope === 'partner' ? '/partners' : '/corporate' } }),
        store: new PersistentSessionStore({ scope, firestoreProvider }),
      });
    }
    return (req, res, next) => middlewares[req.path.startsWith('/partners/') ? 'partner'
      : req.path.startsWith('/corporate/') ? 'corporate' : 'admin'](req, res, next);
  };
  const fixture = middleware => {
    const app = express(); app.use(middleware);
    app.get(['/seed', '/pending', '/partners/seed', '/corporate/seed'], (req, res) => {
      if (req.path.startsWith('/partners/')) req.session.partnerLogin = { id: 'fixture', at: Date.now() };
      else if (req.path.startsWith('/corporate/')) req.session.corporateLogin = { at: Date.now() };
      else if (req.path === '/pending') req.session.adminPending = { id: 'fixture', csrf: 'fixture' };
      else req.session.adminUser = { secondFactorVerified: true, lastAccessAt: Date.now() };
      res.send('ok');
    });
    app.get(['/status', '/partners/status', '/corporate/status'], (req, res) => res.json({
      admin: Boolean(req.session.adminUser), pending: Boolean(req.session.adminPending),
      partner: Boolean(req.session.partnerLogin), corporate: Boolean(req.session.corporateLogin),
    }));
    return app;
  };
  const servers = [];
  try {
    const old = await listen(fixture(legacy())); servers.push(old);
    const current = await listen(fixture(createWebSessions(options, { persistent: true, firestoreProvider }))); servers.push(current);
    for (const [seed, check, field, expected] of [
      ['/seed', '/status', 'admin', false], ['/pending', '/status', 'pending', false],
      ['/partners/seed', '/partners/status', 'partner', true], ['/corporate/seed', '/corporate/status', 'corporate', true],
    ]) {
      const cookie = (await request(old, seed)).cookie;
      assert.equal((await request(old, check, { cookie })).body[field], true);
      const before = JSON.stringify([...records]);
      assert.equal((await request(current, check, { cookie })).body[field], expected);
      assert.equal(JSON.stringify([...records]), before, '旧DBレコードを一括削除しない');
    }
    // 再開時にも同じ世代を使えば、旧Cookieは無効のまま、新規Cookieだけを共有できる。
    const newCookie = (await request(current, '/seed')).cookie;
    const restarted = await listen(fixture(createWebSessions(options, { persistent: true, firestoreProvider }))); servers.push(restarted);
    assert.equal((await request(restarted, '/status', { cookie: newCookie })).body.admin, true);
    assert.notEqual(adminSessionSecret(secret), secret);
    assert.equal(adminSessionSecret(secret), adminSessionSecret(secret));
    assert.deepEqual(adminSessionSecret([secret, 'older-key']), [adminSessionSecret(secret), adminSessionSecret('older-key')]);
  } finally { await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve)))); }
}

(async () => {
  await blockedRoutes();
  await cookieRevocation();
  console.log('管理者緊急停止: 全経路の503、メール処理停止、旧ログイン・認証待ちCookieの失効、販売店・法人の維持、調査用記録の保持を確認');
})().catch(error => { console.error(error); process.exitCode = 1; });
