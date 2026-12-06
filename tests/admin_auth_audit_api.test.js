const assert = require('assert');
const session = require('express-session');
const { createAdminPasswordHash } = require('../modules/auth/admin_credentials');
const { AdminAuthAudit } = require('../modules/auth/admin_auth_audit');
const { CODE_MS, IDLE_MS } = require('../modules/auth/admin_second_factor');
const { fixtureDB } = require('./admin_auth_audit.test');
const { request, listen } = require('./partner_http_helper');

// 実メール・本番DB・設定ファイルの資格情報を使わない。
process.env.NODE_ENV = 'test';
process.env.ROOT_URL = 'http://localhost:3000';
process.env.FIREBASE_ADMIN_CREDENTIALS = '';
process.env.SESSION_SECRET = 'fixture-admin-audit-cookie-key';
process.env.ADMIN_EMAIL = 'admin@example.invalid';
const password = 'fixture-admin-audit-password';
process.env.ADMIN_PASSWORD_HASH = createAdminPasswordHash(password);
process.env.SENDGRID_API_KEY = '';
process.env.LINE_CHANNEL_ACCESS_TOKEN = 'fixture-no-network';
process.env.LINE_KYODOSHI_CHANNEL_ACCESS_TOKEN = 'fixture-no-network';
const app = require('../app');
// 緊急停止は別テストで検証し、ここでは従来の認証・権限制御を検証する。
app.locals.adminAccessTestEnabled = true;

async function main() {
  const db = fixtureDB(), logs = [], warnings = [];
  let now = Date.now(), code, mailCount = 0, mailFails = false;
  const makeAudit = provider => new AdminAuthAudit({ persistent: true, firestoreProvider: provider,
    now: () => now, log: row => logs.push(row), warn: row => warnings.push(row) });
  app.locals.adminAuthAudit = makeAudit(() => db);
  app.locals.adminChallengeStore.now = () => now;
  app.locals.adminAuthNow = () => now;
  app.locals.adminLoginMailer = { async send(message) {
    mailCount++;
    if (mailFails) throw new Error('PRIVATE_MAIL_ERROR');
    code = message.text.match(/\d{6}/)[0];
  } };
  app.set('trust proxy', 1);
  const server = await listen(app);
  let ipCounter = 1;
  const headers = () => ({ 'X-Forwarded-For': '203.0.113.99, 198.51.100.' + ipCounter++, 'User-Agent': 'Audit fixture' });
  const cookie = response => response.headers['set-cookie']?.find(value => value.startsWith('connect.sid='))?.split(';')[0];
  const post = (path, body, sid, extra = {}) => request(server, path, {
    method: 'POST', body, cookie: sid, headers: { ...headers(), ...extra }, token: 'SECRET_AUTHORIZATION',
  });
  const pending = async () => {
    const before = logs.length;
    const result = await post('/admin/login', { email: process.env.ADMIN_EMAIL, password });
    assert.equal(result.status, 302);
    const sid = cookie(result);
    const view = await request(server, '/admin', { cookie: sid });
    const csrf = view.text.match(/name="csrf" value="([a-f0-9]+)"/)[1];
    return { sid, csrf, code, attempt: logs[before].attemptID };
  };
  const verify = value => post('/admin/verify-code', { csrf: value.csrf, code: value.code }, value.sid);
  const originalSet = session.MemoryStore.prototype.set;
  const originalDestroy = session.MemoryStore.prototype.destroy;
  try {
    assert(app.locals.adminAuthAudit instanceof AdminAuthAudit);
    let result = await post('/admin/login', { email: process.env.ADMIN_EMAIL, password: 'SECRET_BAD_PASSWORD' });
    assert.equal(result.status, 302);
    assert.equal(mailCount, 0);
    assert.equal(logs.at(-1).event, 'password_rejected');
    assert.equal(logs.at(-1).reason, 'invalid_credentials');
    assert.equal(logs.at(-1).sourceIP, '198.51.100.1');
    await post('/admin/login', {});
    assert.equal(logs.at(-1).reason, 'missing_credentials');
    await post('/admin/verify-code', { csrf: 'SECRET_CSRF', code: '123456' });
    assert.equal(logs.at(-1).reason, 'challenge_missing');

    let value = await pending();
    assert.deepEqual(logs.filter(row => row.attemptID === value.attempt).map(row => row.event),
      ['password_verified', 'code_sent']);
    assert.equal((await request(server, '/admin/mojidas', { cookie: value.sid })).status, 302);
    await post('/admin/verify-code', { csrf: 'SECRET_CSRF', code: value.code }, value.sid);
    assert.equal(logs.at(-1).reason, 'csrf_rejected');
    const wrong = value.code === '000000' ? '111111' : '000000';
    await post('/admin/verify-code', { csrf: value.csrf, code: wrong }, value.sid);
    assert.equal(logs.at(-1).event, 'code_rejected');
    result = await verify(value);
    assert.equal(result.status, 302);
    const signed = cookie(result);
    assert.notEqual(signed, value.sid);
    assert.equal(logs.at(-1).event, 'login_succeeded');
    assert.equal(logs.at(-1).attemptID, value.attempt);
    assert.equal(logs.at(-2).event, 'code_verified');
    assert.equal((await request(server, '/admin/mojidas', { cookie: signed })).status, 200);
    assert.equal((await request(server, '/admin/mojidas', { cookie: value.sid })).status, 302);
    await verify(value);
    assert.equal(logs.at(-1).event, 'code_rejected', '使用済みコードと旧Cookieで成功を記録しない');
    const beforeLogout = db.rows.size;
    await post('/admin/logout', {}, signed);
    assert.equal(logs.at(-1).event, 'logout_succeeded');
    assert.equal(logs.at(-1).attemptID, value.attempt);
    assert.equal(db.rows.size, beforeLogout + 1, 'ログアウトしても過去の履歴を保持');
    assert.equal((await request(server, '/admin/mojidas', { cookie: signed })).status, 302);

    value = await pending();
    await post('/admin/cancel-code', { csrf: value.csrf }, value.sid);
    assert.equal(logs.at(-1).event, 'challenge_cancelled');
    assert.equal(logs.at(-1).attemptID, value.attempt);
    const another = await pending();
    assert.notEqual(value.attempt, another.attempt, '再送には新しいパスワード確認の試行IDを使う');
    now += CODE_MS;
    await verify(another);
    assert.equal(logs.at(-1).event, 'code_rejected');

    mailFails = true;
    const beforeMail = logs.length;
    await post('/admin/login', { email: process.env.ADMIN_EMAIL, password });
    assert.deepEqual(logs.slice(beforeMail).map(row => row.event),
      ['password_verified', 'code_send_failed', 'login_failed']);
    mailFails = false;

    value = await pending();
    let failSave = true;
    session.MemoryStore.prototype.set = function (sid, row, callback) {
      if (failSave && row.adminUser) { failSave = false; return callback(new Error('PRIVATE_SESSION_ERROR')); }
      return originalSet.call(this, sid, row, callback);
    };
    result = await verify(value);
    session.MemoryStore.prototype.set = originalSet;
    assert.equal(logs.at(-1).event, 'login_failed');
    assert.equal(logs.at(-1).reason, 'session_error');
    assert(!logs.some(row => row.attemptID === value.attempt && row.event === 'login_succeeded'));
    assert.equal((await request(server, '/admin/mojidas', { cookie: cookie(result) })).status, 302);

    value = await pending();
    result = await verify(value);
    const expiryCookie = cookie(result);
    now += IDLE_MS;
    assert.equal((await request(server, '/admin/mojidas', { cookie: expiryCookie })).status, 302);
    await Promise.all([...app.locals.adminAuthAudit.pendingWrites]);
    assert.equal(logs.at(-1).event, 'session_expired');
    assert.equal(logs.at(-1).reason, 'idle_timeout');
    assert.equal(logs.at(-1).attemptID, value.attempt);

    const limitIP = { 'X-Forwarded-For': '198.51.100.250' };
    for (let i = 0; i < 11; i++) result = await post('/admin/login',
      { email: process.env.ADMIN_EMAIL, password: 'bad' }, undefined, limitIP);
    assert.equal(logs.at(-1).event, 'rate_limited');
    assert(result.headers['retry-after']);
    assert.equal(logs.at(-1).sourceIP, '198.51.100.250');

    // 監査DBの障害は、認証成功の偽装や正しいコードの拒否につなげない。
    app.locals.adminAuthAudit = makeAudit(() => { throw new Error('PRIVATE_DATABASE_ERROR'); });
    value = await pending();
    result = await verify(value);
    const fallbackCookie = cookie(result);
    assert.equal((await request(server, '/admin/mojidas', { cookie: fallbackCookie })).status, 200);
    assert.equal(logs.at(-1).event, 'login_succeeded');
    assert(warnings.some(row => row.reason === 'storage_failed'));
    session.MemoryStore.prototype.destroy = function (sid, callback) { callback(new Error('PRIVATE_DESTROY_ERROR')); };
    assert.equal((await post('/admin/logout', {}, fallbackCookie)).status, 500);
    assert.equal(logs.at(-1).event, 'logout_failed');
    session.MemoryStore.prototype.destroy = originalDestroy;
    await post('/admin/logout', {}, fallbackCookie);
    assert.equal(logs.at(-1).event, 'logout_succeeded');

    const serialized = JSON.stringify([...db.rows.values(), ...logs, ...warnings]);
    for (const secret of [password, 'SECRET_BAD_PASSWORD', 'SECRET_AUTHORIZATION', 'SECRET_CSRF',
      'PRIVATE_DATABASE_ERROR', 'PRIVATE_MAIL_ERROR', 'PRIVATE_SESSION_ERROR', 'PRIVATE_DESTROY_ERROR',
      value.csrf, value.sid]) assert(!serialized.includes(secret), secret);
    assert(!serialized.includes('203.0.113.99'));
    assert(logs.every(row => !row.userAgent.includes('\n')));
    console.log('管理者認証HTTP監査: 不一致は未送信、コード前の拒否、成功・失敗・再送・失効・ログアウト、DB障害時の認証維持を確認');
  } finally {
    session.MemoryStore.prototype.set = originalSet;
    session.MemoryStore.prototype.destroy = originalDestroy;
    await Promise.all([...app.locals.adminAuthAudit.pendingWrites]);
    await new Promise(resolve => server.close(resolve));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
