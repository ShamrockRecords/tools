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

async function restoredRoutes() {
  let sideEffects = 0;
  app.locals.adminAuthAudit = new AdminAuthAudit({ log() {} });
  app.locals.adminLoginMailer = { async send() { sideEffects++; } };
  const server = await listen(app);
  try {
    const login = await request(server, '/admin');
    assert.equal(login.status, 200);
    assert(login.text.includes('管理ログイン'));
    for (const path of ['/admin/password', '/admin/mojidas', '/admin/udtalk-word-account-claims']) {
      assert.equal((await request(server, path)).status, 302, '管理機能にはログインが必要');
    }
    assert.equal((await request(server, '/youyaku')).status, 302);
    for (const path of ['/line/debug', '/lineKyodoshi/debug']) {
      assert.equal((await request(server, path, { method: 'POST', body: {} })).status, 401);
    }
    assert.equal(sideEffects, 0);
    for (const path of ['/partners', '/corporate']) assert.equal((await request(server, path)).status, 200);
    assert.equal((await request(server, '/udtalk/word-account-claim')).status, 503);
    process.env.NODE_ENV = 'production';
    let next = false;
    blockSuspendedAdminAccess({ app: { locals: {} } }, {}, () => { next = true; });
    assert(next, '本番でも通常ログインを復旧');
  } finally {
    process.env.NODE_ENV = 'test';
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
  await restoredRoutes();
  await cookieRevocation();
  console.log('管理者ログイン復旧: 通常の認証必須、旧ログイン・認証待ちCookieの失効維持、販売店・法人の維持、調査用記録の保持を確認');
})().catch(error => { console.error(error); process.exitCode = 1; });
