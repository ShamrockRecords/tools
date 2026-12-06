const assert = require('assert');
const crypto = require('crypto');
const session = require('express-session');
const { adminSessionSecret } = require('../modules/auth/admin_access_control');
const { blockSuspendedClaims } = require('../modules/udtalk/claim_access_control');
const { request, listen } = require('./partner_http_helper');

process.env.NODE_ENV = 'test';
process.env.ROOT_URL = 'http://localhost:3000';
process.env.FIREBASE_ADMIN_CREDENTIALS = '';
process.env.SENDGRID_API_KEY = '';
process.env.ADMIN_EMAIL = 'fixture@example.invalid';
process.env.SESSION_SECRET = 'isolated-public-form-shutdown';
process.env.LINE_CHANNEL_ACCESS_TOKEN = 'fixture-no-network';
process.env.LINE_KYODOSHI_CHANNEL_ACCESS_TOKEN = 'fixture-no-network';
const app = require('../app');

async function main() {
  let submitted = 0, recoverySent = 0, sessionReads = 0;
  app.locals.adminAuthAudit = { async record() {} };
  app.locals.udtalkWordAccountClaimStore = {
    async submit() { submitted++; throw new Error('停止中は申請を保存しない'); },
    async sendRecovery() { recoverySent++; throw new Error('停止中は復旧完了メールを送らない'); },
  };
  const originalGet = session.MemoryStore.prototype.get;
  session.MemoryStore.prototype.get = function(...args) { sessionReads++; return originalGet.apply(this, args); };
  const signature = crypto.createHmac('sha256', adminSessionSecret(process.env.SESSION_SECRET))
    .update('fixture-session').digest('base64').replace(/=+$/, '');
  const cookie = 'connect.sid=' + encodeURIComponent('s:fixture-session.' + signature);
  const server = await listen(app);
  const paths = ['/udtalk/word-account-claim', '/udtalk/word-account-claim/',
    '/udtalk/word-account-claim/complete', '/UDTALK/WORD-ACCOUNT-CLAIM',
    '/udtalk/word-account-claim?udtalkClaimAccessTestEnabled=true'];
  try {
    for (const path of paths) {
      for (const method of ['GET', 'POST', 'PUT', 'HEAD', 'OPTIONS']) {
        const result = await request(server, path, { method, cookie,
          body: method === 'HEAD' ? undefined : { udtalkClaimAccessTestEnabled: true },
          headers: { 'X-Udtalk-Claim-Access-Test-Enabled': 'true' } });
        assert.equal(result.status, 503, `${method} ${path}`);
        if (method !== 'HEAD') assert.equal(result.text, '現在、申請フォームの受付を一時停止しています。');
        assert.equal(result.headers['cache-control'], 'no-store');
        assert.equal(result.headers['x-content-type-options'], 'nosniff');
        assert.equal(result.headers['set-cookie'], undefined, '新しいセッションを保存しない');
      }
    }
    // 開いたままのフォーム、壊れたアップロード、圧縮本文も解析前に拒否する。
    for (const headers of [
      { 'Content-Type': 'multipart/form-data; boundary=fixture' },
      { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
    ]) assert.equal((await request(server, paths[0], { method: 'POST', cookie, headers, body: { invalid: true } })).status, 503);
    const english = await request(server, paths[0] + '?lang=en');
    assert.equal(english.status, 503);
    assert.equal(english.text, 'Application submissions are temporarily suspended.');
    assert.equal(submitted, 0); assert.equal(sessionReads, 0);

    assert.equal((await request(server, '/admin')).status, 503);
    assert.equal((await request(server, '/admin/udtalk-word-account-claims/' + 'a'.repeat(64) + '/recovery-email',
      { method: 'POST', cookie })).status, 503);
    assert.equal(recoverySent, 0);
    // 管理者用の回帰テスト指定で公開フォームの停止が解除されない。
    app.locals.adminAccessTestEnabled = true;
    assert.equal((await request(server, paths[0])).status, 503);
    app.locals.adminAccessTestEnabled = false;
    for (const path of ['/partners', '/corporate']) assert.equal((await request(server, path)).status, 200);

    process.env.NODE_ENV = 'production';
    let next = false, status;
    blockSuspendedClaims({ query: {}, app: { locals: { udtalkClaimAccessTestEnabled: true } } },
      { set() {}, status(value) { status = value; return this; }, type() { return this; }, send() {} },
      () => { next = true; });
    assert.equal(status, 503); assert(!next);
    console.log('公開申請の停止: 全メソッド・旧フォーム送信・画像/本文解析前の拒否、日英案内、保存/メール停止、管理者停止維持と販売店/法人の継続を確認');
  } finally {
    process.env.NODE_ENV = 'test';
    session.MemoryStore.prototype.get = originalGet;
    await new Promise(resolve => server.close(resolve));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
