const assert = require('assert');
const { blockSuspendedClaims } = require('../modules/udtalk/claim_access_control');
const { request, listen } = require('./partner_http_helper');
process.env.NODE_ENV = 'test';
process.env.ROOT_URL = 'http://localhost:3000';
process.env.FIREBASE_ADMIN_CREDENTIALS = '';
process.env.SENDGRID_API_KEY = '';
process.env.ADMIN_EMAIL = 'fixture@example.invalid';
process.env.SESSION_SECRET = 'isolated-public-form-email';
process.env.LINE_CHANNEL_ACCESS_TOKEN = 'fixture-no-network';
process.env.LINE_KYODOSHI_CHANNEL_ACCESS_TOKEN = 'fixture-no-network';
const app = require('../app');

async function main() {
  let submitted = 0, recoverySent = 0;
  app.locals.adminAuthAudit = { async record() {} };
  app.locals.udtalkWordAccountClaimStore = {
    async submit() { submitted++; throw new Error('未確認では申請を保存しない'); },
    async sendRecovery() { recoverySent++; throw new Error('未ログインでは復旧完了メールを送らない'); },
  };
  const server = await listen(app);
  try {
    for (const path of ['/udtalk/word-account-claim', '/udtalk/word-account-claim/', '/UDTALK/WORD-ACCOUNT-CLAIM']) {
      const page = await request(server, path);
      assert.equal(page.status, 200);
      assert(page.text.includes('確認コードを送る'));
      assert.equal((await request(server, path, { method: 'POST', body: { udtalkClaimAccessTestEnabled: true },
        headers: { 'X-Udtalk-Claim-Access-Test-Enabled': 'true' } })).status, 403);
      assert(page.headers['cache-control'].includes('no-store'));
    }
    assert.equal((await request(server, '/udtalk/word-account-claim/complete')).status, 302);
    assert.equal(submitted, 0);
    assert.equal((await request(server, '/admin')).status, 200);
    assert.equal((await request(server, '/admin/udtalk-word-account-claims/' + 'a'.repeat(64) + '/recovery-email',
      { method: 'POST' })).status, 302);
    assert.equal(recoverySent, 0);
    for (const path of ['/partners', '/corporate']) assert.equal((await request(server, path)).status, 200);
    process.env.NODE_ENV = 'production';
    let next = false;
    blockSuspendedClaims({ app: { locals: {} } }, {}, () => { next = true; });
    assert(next, '通常のメール確認付き受付へ進む');
    console.log('公開申請の再開: メール確認画面・未確認POST拒否、管理者保護、販売店/法人画面の継続を確認');
  } finally {
    process.env.NODE_ENV = 'test';
    await new Promise(resolve => server.close(resolve));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
