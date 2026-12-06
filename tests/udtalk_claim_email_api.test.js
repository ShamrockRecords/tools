const assert = require('assert');
const http = require('http');
const { ClaimEmailVerification, VERIFIED_MS } = require('../modules/udtalk/claim_email_verification');
const { credentialDB } = require('./fixtures/admin_credential_fixture');
const { createFixture, validClaim, screenshot } = require('./fixtures/udtalk_claim_fixture');

process.env.NODE_ENV = 'test';
process.env.ROOT_URL = 'http://localhost:3000';
process.env.FIREBASE_ADMIN_CREDENTIALS = '';
process.env.SENDGRID_API_KEY = '';
process.env.ADMIN_EMAIL = 'fixture@example.invalid';
process.env.SESSION_SECRET = 'isolated-claim-email-api';
process.env.LINE_CHANNEL_ACCESS_TOKEN = 'fixture-no-network';
process.env.LINE_KYODOSHI_CHANNEL_ACCESS_TOKEN = 'fixture-no-network';
const app = require('../app');
const FORM = '/udtalk/word-account-claim';
function request(server, path, { method = 'GET', body, cookie, headers = {} } = {}) {
  const data = body && (Buffer.isBuffer(body) ? body : Buffer.from(new URLSearchParams(body).toString()));
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port: server.address().port, path, method,
      headers: { ...(data ? { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': data.length } : {}),
        ...headers, ...(cookie ? { Cookie: cookie } : {}) } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString(), headers: res.headers,
        cookie: res.headers['set-cookie']?.find(value => value.startsWith('connect.sid='))?.split(';')[0] || cookie }));
    });
    req.on('error', reject); req.end(data);
  });
}
const field = (page, name) => page.text.match(new RegExp(`name="${name}" value="([^"]+)"`))[1];
const messageCode = message => message.text.match(/\b\d{6}\b/)[0];
function multipart(fields) {
  const boundary = 'fixture-claim-email-boundary';
  const parts = Object.entries(fields).map(([key, value]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`));
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="screenshot"; filename="capture.png"\r\nContent-Type: image/png\r\n\r\n`), screenshot.buffer, Buffer.from(`\r\n--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` } };
}

async function main() {
  const db = credentialDB(), messages = [], fixture = createFixture({ adminEmail: 'admin@example.invalid' });
  let now = 1800000000000;
  const options = { persistent: true, firestoreProvider: () => db, now: () => now, secret: process.env.SESSION_SECRET,
    mailer: { async send(message) { messages.push(message); } } };
  app.locals.udtalkClaimEmailVerification = new ClaimEmailVerification(options);
  app.locals.udtalkWordAccountClaimStore = fixture.store;
  const server = await new Promise(resolve => { const active = app.listen(0, '127.0.0.1', () => resolve(active)); });
  try {
    const entry = await request(server, FORM), cookie = entry.cookie, emailCSRF = field(entry, 'emailCSRF');
    const post = (step, body, other = cookie) => request(server, `${FORM}/email/${step}`, { method: 'POST', cookie: other, body: { emailCSRF, ...body } });
    assert.equal(entry.status, 200);
    assert(entry.text.includes('確認コードを送る'));
    assert(entry.text.includes('法人向けプランでアカウントを発行されている方は対象外'));
    assert(!entry.text.includes('name="accountName"'));
    assert(!entry.text.includes('type="file"'));
    assert(entry.headers['cache-control'].includes('no-store'));
    assert(entry.headers['content-security-policy'].includes("frame-ancestors 'none'"));
    await request(server, FORM, { cookie });
    assert.equal(messages.length, 0, 'GETではメールを送らない');
    // multipartの終端がない場合も画像パーサーより先に拒否する。
    const unverified = await request(server, FORM, { method: 'POST', cookie, body: Buffer.from('invalid upload'),
      headers: { 'Content-Type': 'multipart/form-data; boundary=missing' } });
    assert.equal(unverified.status, 403);
    assert(unverified.text.includes('メールアドレスの確認が必要'));
    assert.equal((await post('request', { email: validClaim.email, emailCSRF: 'forged' })).status, 403);
    assert.equal((await post('request', { email: 'invalid' })).status, 400);
    assert.equal(messages.length, 0);
    assert.equal((await post('request', { email: validClaim.email })).status, 303);
    const firstCode = messageCode(messages[0]);
    assert.equal((await post('request', { email: validClaim.email })).status, 429);
    assert.equal(messages.length, 1);
    const pending = await request(server, FORM, { cookie });
    assert(pending.text.includes('name="code"'));
    assert(!pending.text.includes(firstCode));
    assert.equal(fixture.records.size, 0); assert.equal(fixture.objects.size, 0); assert.equal(fixture.deliveries.length, 0);
    const other = await request(server, FORM);
    assert.equal((await post('verify', { code: firstCode, emailCSRF: field(other, 'emailCSRF') }, other.cookie)).status, 400);
    assert(!(await request(server, FORM, { cookie: other.cookie })).text.includes('name="accountName"'));
    assert.equal((await post('verify', { code: firstCode, emailCSRF: 'wrong' })).status, 403);
    assert.equal((await post('verify', { code: firstCode })).status, 303);
    // 別プロセスのサービスに差し替えても確認状態は共有される。
    app.locals.udtalkClaimEmailVerification = new ClaimEmailVerification(options);
    const form = await request(server, FORM, { cookie });
    assert(form.text.includes('name="accountName"'));
    assert(form.text.includes('type="hidden" name="email" value="owner@example.com"'));
    assert(!form.text.includes('type="email"'));
    const fields = { ...validClaim, requestID: field(form, 'requestID'), formToken: field(form, 'formToken') };
    const send = (body = fields, otherCookie = form.cookie) => request(server, FORM, { method: 'POST', cookie: otherCookie, ...multipart(body) });
    assert.equal((await send(fields, other.cookie)).status, 403);
    assert.equal((await send({ ...fields, formToken: 'a'.repeat(64) })).status, 403);
    assert.equal((await send({ ...fields, email: 'attacker@example.com', emailConfirmation: 'attacker@example.com' })).status, 403);
    assert.equal(fixture.records.size, 0); assert.equal(fixture.objects.size, 0); assert.equal(fixture.deliveries.length, 0);
    fixture.db.fail = true;
    assert.equal((await send()).status, 503);
    assert.equal(fixture.records.size, 0); assert.equal(fixture.objects.size, 1); assert.equal(fixture.deliveries.length, 0);
    const accepted = await send();
    assert.equal(accepted.status, 303);
    assert.equal(accepted.headers.location, FORM + '/complete');
    assert.equal(fixture.records.size, 1); assert.equal(fixture.objects.size, 1); assert.equal(fixture.deliveries.length, 2);
    const saved = structuredClone(fixture.records.get(fields.formToken));
    assert.equal(saved.email, validClaim.email);
    assert.equal(saved.emailVerifiedAt.getTime(), now);
    assert.deepStrictEqual((await fixture.store.screenshot(fields.formToken)).buffer, screenshot.buffer);
    assert((await request(server, FORM + '/complete', { cookie: accepted.cookie })).text.includes('申請を受け付けました'));
    assert.equal((await send()).status, 303);
    assert.equal((await send({ ...fields, accountName: 'changed' })).status, 409);
    assert.equal(fixture.deliveries.length, 2);
    assert.deepStrictEqual(fixture.records.get(fields.formToken), saved);
    assert.equal((await post('verify', { code: firstCode })).status, 303);
    const reopened = await request(server, FORM, { cookie });
    assert.equal(field(reopened, 'requestID'), fields.requestID, '確認済みコードの再送で別の申請を作らない');
    assert.equal((await post('cancel', { emailCSRF: 'forged' })).status, 403);
    assert.equal((await post('cancel', {})).status, 303);
    assert.equal((await send()).status, 403, '取り消し後は開いていたフォームも送れない');
    assert.deepStrictEqual(fixture.records.get(fields.formToken), saved);
    now += 60000;
    assert.equal((await post('request', { email: validClaim.email })).status, 303);
    assert.equal((await post('verify', { code: messageCode(messages[1]) })).status, 303);
    const fresh = await request(server, FORM, { cookie });
    const freshFields = { ...validClaim, requestID: field(fresh, 'requestID'), formToken: field(fresh, 'formToken') };
    assert.notEqual(freshFields.requestID, fields.requestID);
    assert.equal((await send()).status, 403, '前の確認で開いたフォームを使い回せない');
    now += VERIFIED_MS;
    assert.equal((await send(freshFields)).status, 403);
    assert.equal(fixture.records.size, 1);
    db.failRead = true;
    assert.equal((await request(server, FORM, { cookie })).status, 503, 'DB障害時は確認を省略しない');
    db.failRead = false;
    const english = await request(server, FORM + '?lang=en');
    assert(english.text.includes('Send verification code'));
    assert(!english.text.includes('udtalk.claim.verification'));
    assert.equal((await request(server, FORM + '/email/request?lang=en', { method: 'POST', cookie: english.cookie,
      body: { emailCSRF: field(english, 'emailCSRF'), email: 'english@example.com' } })).status, 303);
    assert(messages[2].text.includes('Enter it in the browser'));
    console.log('申請メール確認HTTP: 3段階受付、CSRF・別ブラウザー・改ざん・期限切れ拒否、画像処理前の確認、保存失敗後の回復、重複抑止・既存データ保持・日英表示を確認');
  } finally { await new Promise(resolve => server.close(resolve)); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
