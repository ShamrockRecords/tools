const assert = require('assert');
const session = require('express-session');
const { createAdminPasswordHash } = require('../modules/auth/admin_credentials');
const { AdminCredentialStore } = require('../modules/auth/admin_credential_store');
const { AdminAuthAudit } = require('../modules/auth/admin_auth_audit');
const { credentialDB } = require('./fixtures/admin_credential_fixture');
const { request, listen } = require('./partner_http_helper');

process.env.NODE_ENV = 'test';
process.env.ROOT_URL = 'http://localhost:3000';
process.env.FIREBASE_ADMIN_CREDENTIALS = '';
process.env.SENDGRID_API_KEY = '';
process.env.ADMIN_EMAIL = 'admin@example.invalid';
process.env.ADMIN_PASSWORD_HASH = createAdminPasswordHash('old-fixture-password');
process.env.SESSION_SECRET = 'isolated-password-cookie-key';
process.env.LINE_CHANNEL_ACCESS_TOKEN = 'fixture-no-network';
process.env.LINE_KYODOSHI_CHANNEL_ACCESS_TOKEN = 'fixture-no-network';
const app = require('../app');

async function main() {
  const db = credentialDB(), logs = [], deliveries = [], savedSessions = [];
  const storeOptions = { persistent: true, firestoreProvider: () => db };
  app.locals.adminCredentialStore = new AdminCredentialStore(storeOptions);
  app.locals.adminAuthAudit = new AdminAuthAudit({ log: row => logs.push(row) });
  app.locals.adminLoginMailer = { async send(message) { deliveries.push(message); } };
  app.set('trust proxy', 1);
  const originalSet = session.MemoryStore.prototype.set;
  session.MemoryStore.prototype.set = function(id, data, callback) {
    savedSessions.push(JSON.stringify(data)); return originalSet.call(this, id, data, callback);
  };
  const server = await listen(app);
  let ip = 1;
  const headers = () => ({ 'X-Forwarded-For': `198.51.100.${ip++}` });
  const cookie = result => result.headers['set-cookie']?.find(value => value.startsWith('connect.sid='))?.split(';')[0];
  const post = (path, body, sid, extra = {}) => request(server, path, { method: 'POST', body, cookie: sid, headers: { ...headers(), ...extra } });
  const pending = async (password = 'old-fixture-password') => {
    const response = await post('/admin/login', { email: process.env.ADMIN_EMAIL, password });
    assert.equal(response.status, 302);
    const sid = cookie(response);
    const view = await request(server, '/admin', { cookie: sid });
    return { sid, csrf: view.text.match(/name="csrf" value="([a-f0-9]+)"/)[1],
      code: deliveries.at(-1).text.match(/\d{6}/)[0] };
  };
  const finish = value => post('/admin/verify-code', { csrf: value.csrf, code: value.code }, value.sid);
  const login = async password => cookie(await finish(await pending(password)));
  const form = async sid => {
    const result = await request(server, '/admin/password', { cookie: sid });
    assert.equal(result.status, 200); assert.equal(result.headers['cache-control'], 'no-store');
    assert(result.headers['content-security-policy'].includes("form-action 'self'"));
    assert(!result.text.includes('<script'));
    return result.text.match(/name="csrfToken" value="([a-f0-9]+)"/)[1];
  };
  try {
    assert.equal((await request(server, '/admin')).status, 200, '通常ログインは停止解除済み');
    assert.equal((await request(server, '/admin/password')).status, 302);
    assert.equal((await post('/admin/password', { newPassword: 'forged-password' })).status, 302);
    const a = await login(), b = await login(), waiting = await pending();
    assert((await request(server, '/admin', { cookie: a })).text.includes('href="/admin/password"'));
    const csrfToken = await form(a);
    const body = { csrfToken, currentPassword: 'old-fixture-password', newPassword: 'new-fixture-password', confirmation: 'new-fixture-password' };
    const before = JSON.stringify([...db.rows]);
    for (const [change, status] of [[{ csrfToken: 'あ'.repeat(64) }, 403], [{ csrfToken: '' }, 403],
      [{ currentPassword: 'wrong-fixture-password' }, 400], [{ confirmation: 'different' }, 400],
      [{ newPassword: 'short', confirmation: 'short' }, 400],
      [{ newPassword: 'old-fixture-password', confirmation: 'old-fixture-password' }, 400]]) {
      const result = await post('/admin/password', { ...body, ...change }, a);
      assert.equal(result.status, status); assert(!result.text.includes('new-fixture-password'));
      assert.equal(JSON.stringify([...db.rows]), before);
    }
    await request(server, '/admin', { cookie: a });
    assert.equal(JSON.stringify([...db.rows]), before, 'キャンセル・画面遷移は認証情報を変更しない');
    db.failCommit = true;
    assert.equal((await post('/admin/password', body, a)).status, 503);
    assert.equal(JSON.stringify([...db.rows]), before);
    db.failCommit = false;
    const change = await post('/admin/password', body, a);
    assert.equal(change.status, 200); assert(change.text.includes('パスワードを変更しました'));
    assert(!change.text.includes('name="newPassword"'));
    assert(logs.some(row => row.event === 'password_changed' && row.route === '/admin/password'));
    assert.equal((await request(server, '/admin/password', { cookie: a })).status, 302);
    assert.equal((await request(server, '/admin/password', { cookie: b })).status, 302, '別ブラウザーの管理者セッションも失効');
    assert.equal((await request(server, '/youyaku', { cookie: b })).status, 302);
    assert.equal((await post('/line/debug', {}, b)).status, 401);
    const successes = logs.filter(row => row.event === 'login_succeeded').length;
    const oldCodeResult = await finish(waiting);
    assert.equal(oldCodeResult.status, 302);
    assert.equal(logs.filter(row => row.event === 'login_succeeded').length, successes);
    assert.equal(logs.at(-1).reason, 'credentials_changed');
    assert.equal((await request(server, '/admin/password', { cookie: cookie(oldCodeResult) || waiting.sid })).status, 302,
      '変更前に届いたコードから新しいCookieを発行してもログイン不可');
    const mailCount = deliveries.length;
    await post('/admin/login', { email: process.env.ADMIN_EMAIL, password: 'old-fixture-password' });
    assert.equal(deliveries.length, mailCount, '旧パスワードで認証コードを送らない');
    app.locals.adminCredentialStore = new AdminCredentialStore(storeOptions);
    const newSession = await login('new-fixture-password');
    const newCSRF = await form(newSession);
    const changedRecord = JSON.stringify([...db.rows]);
    db.failRead = true;
    assert.equal((await request(server, '/admin/password', { cookie: newSession })).status, 503);
    db.failRead = false;
    assert.equal(JSON.stringify([...db.rows]), changedRecord);
    for (let i = 0; i < 11; i++) {
      const result = await post('/admin/password', { ...body, csrfToken: newCSRF, currentPassword: 'wrong-fixture-password' }, newSession,
        { 'X-Forwarded-For': '203.0.113.199' });
      assert.equal(result.status, i < 10 ? 400 : 429);
    }
    assert.equal(JSON.stringify([...db.rows]), changedRecord);
    const originalDestroy = session.MemoryStore.prototype.destroy;
    session.MemoryStore.prototype.destroy = function(id, callback) { callback(new Error('PRIVATE_SESSION_ERROR')); };
    try {
      const result = await post('/admin/password', { csrfToken: newCSRF, currentPassword: 'new-fixture-password',
        newPassword: 'last-fixture-password', confirmation: 'last-fixture-password' }, newSession);
      assert.equal(result.status, 200);
      assert(result.text.includes('パスワードを変更しました'));
      assert(logs.some(row => row.event === 'logout_failed' && row.reason === 'session_error'));
    } finally { session.MemoryStore.prototype.destroy = originalDestroy; }
    assert.equal((await request(server, '/admin/password', { cookie: newSession })).status, 302,
      'セッション破棄が失敗して旧レコードが残っても世代検証で拒否');
    assert(await app.locals.adminCredentialStore.verify(process.env.ADMIN_EMAIL, 'last-fixture-password'));
    const serialized = JSON.stringify(logs) + savedSessions.join('');
    for (const secret of ['old-fixture-password', 'new-fixture-password', 'last-fixture-password', 'wrong-fixture-password', 'PRIVATE_SESSION_ERROR', 'scrypt$']) assert(!serialized.includes(secret));
    assert.equal((await request(server, '/partners')).status, 200);
    assert.equal((await request(server, '/corporate')).status, 200);
    assert.equal((await request(server, '/udtalk/word-account-claim')).status, 200, '公開申請はメール確認から開始');
    console.log('管理者パスワードHTTP: 通常ログイン、2段階認証、CSRF、変更・キャンセル・失敗、全管理者セッション/認証待ち失効、再ログイン、レート制限、秘密値非保存を確認');
  } finally {
    session.MemoryStore.prototype.set = originalSet;
    await new Promise(resolve => server.close(resolve));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
