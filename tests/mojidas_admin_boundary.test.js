const assert = require('assert');
const express = require('express');
const http = require('http');
const { createMojidasRouter } = require('../routes/api/mojidas');
const { createUdtalkRouter } = require('../routes/udtalk');
const { createWebSessions } = require('../modules/auth/web_sessions');
const { adminActivity } = require('../modules/auth/admin_second_factor');
const { FirebaseAuthError } = require('../modules/auth/firebase_auth_rest');

async function main() {
  const user = { uid: 'ordinary-user', email: 'admin@example.com', emailVerified: true };
  let sends = 0;
  const app = express();
  app.use(express.json());
  app.use(createWebSessions({ secret: 'boundary-fixture', resave: false, saveUninitialized: false }));
  app.use((req, res, next) => { req.setLocale = () => {}; next(); });
  app.use('/admin', adminActivity);
  app.use('/admin/udtalk-word-account-claims', createUdtalkRouter({ admin: true,
    store: { sendRecovery: async () => { sends++; }, list: async () => { throw new Error('管理者画面へ到達不可'); } } }));
  app.use('/api/mojidas', createMojidasRouter({
    authClient: {
      login: async () => ({ accessToken: 'fixture-valid-token', user: { id: user.uid, email: user.email } }),
      publicUser: value => ({ id: value.uid, email: value.email }),
      verifyAccessToken: async token => {
        if (token !== 'fixture-valid-token') throw new FirebaseAuthError('ID_TOKEN_REVOKED', 'revoked', 401);
        return user;
      },
    },
    userStore: { recordLogin: async () => {} },
    creditStore: { getBalance: async ({ userID }) => { assert.equal(userID, user.uid); return { availableMilliseconds: 0 }; } },
    dictionaryStore: { getChanges: async ({ userID }) => { assert.equal(userID, user.uid); return { changes: [] }; } },
    partnerStore: null,
  }));
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const request = (path, { method = 'GET', body, bearer, cookie } = {}) => new Promise((resolve, reject) => {
    const bytes = body ? JSON.stringify(body) : undefined;
    const req = http.request({ host: '127.0.0.1', port: server.address().port, path, method,
      headers: { ...(bytes ? { 'Content-Type': 'application/json' } : {}), ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}), ...(cookie ? { Cookie: cookie } : {}) } }, res => {
      let text = ''; res.on('data', part => { text += part; });
      res.on('end', () => resolve({ status: res.statusCode, text, cookies: res.headers['set-cookie'] || [] }));
    }); req.on('error', reject); req.end(bytes);
  });
  try {
    const login = await request('/api/mojidas/auth/login', { method: 'POST', body: {
      email: user.email, password: 'fixture-password', adminUser: { secondFactorVerified: true, email: user.email },
    } });
    assert.equal(login.status, 200);
    const token = JSON.parse(login.text).accessToken;
    const cookie = login.cookies.map(value => value.split(';')[0]).join('; ');
    assert.equal((await request('/api/mojidas/me', { bearer: token })).status, 200);
    assert.equal((await request('/api/mojidas/me', { bearer: 'forged' })).status, 401);
    for (const path of ['/api/mojidas/credits/balance?userID=other-user', '/api/mojidas/dictionary/changes?userID=other-user']) {
      assert.equal((await request(path)).status, 401);
      assert.equal((await request(path, { bearer: token })).status, 200);
    }
    for (const suffix of ['', '/' + 'a'.repeat(64) + '/recovery-email', '/' + 'a'.repeat(64) + '/recovery-email/history']) {
      for (const method of ['GET', 'POST']) {
        const response = await request('/admin/udtalk-word-account-claims' + suffix, {
          method, bearer: token, cookie, body: method === 'POST' ? { adminUser: user, csrfToken: 'forged', confirmed: 'yes' } : undefined,
        });
        assert.equal(response.status, 302, '利用者認証・同じメールアドレスでは管理者権限を取得しない');
      }
    }
    assert.equal(sends, 0);
    console.log('Mojidas→管理者境界: 利用者ログイン・偽造権限・Bearerの流用・UID差し替えをローカルfixtureで確認しました。');
  } finally { await new Promise(resolve => server.close(resolve)); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
