const assert = require('assert');
const crypto = require('crypto');
const { ClaimEmailVerification, CODE_MS, VERIFIED_MS, EMAIL_INTERVAL_MS, normalizeEmail } = require('../modules/udtalk/claim_email_verification');
const { credentialDB } = require('./fixtures/admin_credential_fixture');
const { createFixture, validClaim, screenshot } = require('./fixtures/udtalk_claim_fixture');
const binding = () => crypto.randomBytes(32).toString('hex');
const code = message => message.text.match(/\b\d{6}\b/)[0];
function setup(persistent = true) {
  const db = credentialDB(), messages = [], clock = { now: 1800000000000 };
  const options = { persistent, firestoreProvider: () => db, secret: 'isolated-claim-email-fixture', now: () => clock.now,
    mailer: { async send(message) { messages.push(message); } } };
  const service = new ClaimEmailVerification(options);
  const request = (owner, email = validClaim.email, ip = '192.0.2.1') => service.request({ binding: owner, email, ip });
  return { db, messages, clock, options, service, request };
}
const rejects = (promise, key) => assert.rejects(promise, error => error.key === key);

async function main() {
  assert.equal(normalizeEmail(' Owner@EXAMPLE.COM '), 'Owner@example.com');
  for (const invalid of [null, ['a@b.com'], 'a\nb@x.com', 'x<y@a.com', 'a@b', 'a'.repeat(255) + '@b.com']) {
    assert.throws(() => normalizeEmail(invalid));
  }
  // 実ストアと同じトランザクションと、テスト用メモリーで同じ契約を検証する。
  for (const persistent of [true, false]) {
    const f = setup(persistent), a = binding(), b = binding();
    assert.equal(await f.service.read(a), null);
    await f.request(a);
    const firstCode = code(f.messages[0]);
    assert.equal(f.messages.length, 1);
    assert.deepStrictEqual(await f.service.read(a), { status: 'pending', email: validClaim.email });
    assert.equal(await f.service.verify(b, firstCode), false, '別ブラウザーでは確認できない');
    const wrong = firstCode === '000000' ? '000001' : '000000';
    assert.equal(await f.service.verify(a, wrong), false);
    assert.equal(await f.service.verify(a, firstCode), true);
    const verified = await f.service.read(a);
    assert.equal(verified.status, 'verified');
    assert.equal(await f.service.verify(a, firstCode), false, '確認済みコードを再利用しない');
    assert.deepStrictEqual(await f.service.read(a), verified);
    const claimID = binding();
    await rejects(f.service.authorize(b, verified.requestID, claimID), 'emailRequired');
    await rejects(f.service.authorize(a, crypto.randomUUID(), claimID), 'emailRequired');
    const proof = await f.service.authorize(a, verified.requestID, claimID);
    assert.deepStrictEqual(proof, { email: validClaim.email, verifiedAt: f.clock.now });
    assert.deepStrictEqual(await f.service.authorize(a, verified.requestID, claimID), proof, '同じ申請だけ再試行できる');
    await rejects(f.service.authorize(a, verified.requestID, binding()), 'emailRequired');
    const claims = createFixture();
    const untouched = binding();
    await claims.store.submit(untouched, validClaim, screenshot);
    const snapshot = structuredClone(claims.records.get(untouched));
    await claims.store.submit(claimID, validClaim, screenshot, proof);
    assert.equal(claims.records.get(claimID).emailVerifiedAt.getTime(), f.clock.now);
    await claims.store.submit(claimID, validClaim, screenshot, proof);
    assert.equal(claims.records.size, 2);
    assert.equal(claims.objects.size, 2);
    assert.equal(claims.deliveries.length, 2);
    await rejects(claims.store.submit(binding(), validClaim, screenshot, { ...proof, email: 'other@example.com' }), 'emailRequired');
    assert.deepStrictEqual(claims.records.get(untouched), snapshot, '既存申請を変更しない');
    f.clock.now += VERIFIED_MS;
    assert.equal(await f.service.read(a), null);
    await rejects(f.service.authorize(a, verified.requestID, claimID), 'emailRequired');
  }
  {
    const f = setup(), a = binding();
    await f.request(a);
    const currentCode = code(f.messages[0]), wrong = currentCode === '000000' ? '000001' : '000000';
    for (let i = 0; i < 5; i++) assert.equal(await f.service.verify(a, wrong), false);
    assert.equal(await f.service.verify(a, currentCode), false, '5回失敗後は正解でも拒否');
    assert.equal(await f.service.read(a), null);
    f.clock.now += EMAIL_INTERVAL_MS;
    await f.request(a);
    const fresh = code(f.messages[1]);
    f.clock.now += CODE_MS;
    assert.equal(await f.service.verify(a, fresh), false);
    assert.equal(await f.service.read(a), null);
  }
  {
    const f = setup(), a = binding();
    await f.request(a);
    await f.service.cancel(a);
    assert.equal(await f.service.verify(a, code(f.messages[0])), false);
    assert.equal(await f.service.read(a), null);
    await rejects(f.request(a, 'different@example.com', '192.0.2.2'), 'verificationRate');
    f.clock.now += EMAIL_INTERVAL_MS;
    await f.request(a);
    await f.service.verify(a, code(f.messages[1]));
    const oldGrant = await f.service.read(a);
    f.clock.now += EMAIL_INTERVAL_MS;
    await f.request(a, 'different@example.com');
    await rejects(f.service.authorize(a, oldGrant.requestID, binding()), 'emailRequired');
    await f.service.verify(a, code(f.messages[2]));
    await f.service.cancel(a);
    assert.equal(await f.service.read(a), null);
  }
  {
    const f = setup(), a = binding();
    f.db.retry = true;
    const second = new ClaimEmailVerification(f.options);
    const results = await Promise.allSettled([f.request(a), second.request({ binding: binding(), email: 'OWNER@EXAMPLE.COM', ip: '192.0.2.2' })]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(f.messages.length, 1, '複数プロセス・DB再試行でも1回だけ送信');
    for (let i = 1; i < 5; i++) { f.clock.now += EMAIL_INTERVAL_MS; await f.request(binding(), validClaim.email, `192.0.2.${i + 3}`); }
    f.clock.now += EMAIL_INTERVAL_MS;
    await rejects(f.request(binding(), validClaim.email, '192.0.2.99'), 'verificationRate');
    assert.equal(f.messages.length, 5);
    f.clock.now += 60 * 60 * 1000;
    await f.request(binding());
    assert.equal(f.messages.length, 6);
  }
  {
    const f = setup();
    await Promise.all(Array.from({ length: 10 }, (_, i) => f.request(binding(), `owner${i}@example.com`, '::ffff:192.0.2.3')));
    await rejects(f.request(binding(), 'extra@example.com', '192.0.2.3'), 'verificationRate');
    assert.equal(f.messages.length, 10);
    f.clock.now += 15 * 60 * 1000;
    await f.request(binding(), 'extra@example.com', '192.0.2.3');
  }
  {
    const f = setup(), a = binding();
    await f.request(a);
    const second = new ClaimEmailVerification(f.options);
    const accepted = await Promise.all([f.service.verify(a, code(f.messages[0])), second.verify(a, code(f.messages[0]))]);
    assert.equal(accepted.filter(Boolean).length, 1, '並行確認でも1回だけ確認済みにする');
    const state = await f.service.read(a), first = binding(), other = binding();
    const reservations = await Promise.allSettled([
      f.service.authorize(a, state.requestID, first), second.authorize(a, state.requestID, other),
    ]);
    assert.equal(reservations.filter(result => result.status === 'fulfilled').length, 1, '並行申請でも1つのIDだけ許可する');
  }
  {
    const f = setup(), a = binding();
    f.db.failCommit = true;
    await assert.rejects(f.request(a));
    assert.equal(f.messages.length, 0, '制限や状態を保存できなければメールを送らない');
    assert.equal(f.db.rows.size, 0);
    f.db.failCommit = false;
    f.options.mailer.send = async message => { f.messages.push(message); throw new Error('PRIVATE_MAIL_ERROR'); };
    await rejects(f.request(a), 'verificationSend');
    assert.equal(await f.service.read(a), null);
    assert.equal(await f.service.verify(a, code(f.messages[0])), false);
    await rejects(f.request(binding()), 'verificationRate');
    assert.equal(f.messages.length, 1, '結果不明のメールを自動再送しない');
  }
  {
    const f = setup(), a = binding();
    f.options.mailer.send = async message => { f.messages.push(message); f.db.failCommit = true; };
    await assert.rejects(f.request(a));
    f.db.failCommit = false;
    assert.equal(await f.service.read(a), null, 'メール受付後にDB保存が失敗したら未確認');
    assert.equal(await f.service.verify(a, code(f.messages[0])), false);
    assert.equal(f.messages.length, 1);
  }
  {
    const f = setup(), a = binding(), b = binding();
    await f.request(a);
    const before = new Map(structuredClone([...f.db.rows]));
    f.db.failCommit = true;
    await assert.rejects(f.service.verify(a, code(f.messages[0])));
    assert.deepStrictEqual(f.db.rows, before, '失敗した確認で状態を更新しない');
    f.db.failCommit = false;
    await f.service.verify(a, code(f.messages[0]));
    const grant = await f.service.read(a);
    f.db.failRead = true;
    await assert.rejects(f.service.authorize(a, grant.requestID, binding()));
    f.db.failRead = false;
    const path = 'UDTalk/production/claimEmailVerifications/';
    f.db.rows.set(path + f.service.stateKey(b), structuredClone(f.db.rows.get(path + f.service.stateKey(a))));
    await rejects(f.service.read(b), 'verificationUnavailable');
    const row = f.db.rows.get(path + f.service.stateKey(a));
    row.email = 'forged@example.com';
    await rejects(f.service.authorize(a, grant.requestID, binding()), 'verificationUnavailable');
    const serialized = JSON.stringify([...before]);
    assert(!serialized.includes('192.0.2.1'));
    assert(!serialized.includes('"hash":"' + code(f.messages[0]) + '"'));
  }
  console.log('申請メール確認: ブラウザー拘束、期限・試行回数、共有送信制限、再利用・改ざん拒否、DB/メール障害、既存申請保持を確認');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
