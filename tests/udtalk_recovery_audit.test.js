const assert = require('assert');
const crypto = require('crypto');
const { WordAccountClaimStore } = require('../modules/udtalk/word_account_claim_store');
const { claimDigest, issueConfirmation, verifyConfirmation, recoveryActor } = require('../modules/udtalk/recovery_confirmation');
const { createFixture, validClaim, screenshot } = require('./fixtures/udtalk_claim_fixture');

async function main() {
  const id = 'a'.repeat(64);
  const session = {};
  const now = 1800000000000;
  const token = issueConfirmation(session, id, validClaim, now);
  assert(verifyConfirmation(session, id, token, now));
  for (const [s, claimID, value, time] of [[{}, id, token, now], [session, 'b'.repeat(64), token, now],
    [session, id, token, now + 15 * 60 * 1000], [session, id, token + 'x', now],
    [session, id, token.replace(/^[^.]+/, '0'.repeat(32)), now], [session, id, {}, now]]) {
    assert.equal(verifyConfirmation(s, claimID, value, time), null);
  }
  const actor = recoveryActor({ session: { adminUser: { email: 'admin@example.com', auditAttemptID: 'fixture-login' } },
    ip: '::ffff:192.0.2.1', get: () => 'Chrome\n' + 'x'.repeat(300), body: { email: 'forged@example.com' } });
  assert.equal(actor.email, 'admin@example.com'); assert.equal(actor.ip, '192.0.2.1');
  assert.equal(actor.userAgent.length, 200); assert(!actor.userAgent.includes('\n'));
  const make = async () => {
    const f = createFixture(); await f.store.submit(id, validClaim, screenshot); f.deliveries.length = 0; return f;
  };
  const options = f => ({ operationID: crypto.randomBytes(16).toString('hex'), digest: claimDigest(f.records.get(id)), actor });
  const f = await make();
  const original = structuredClone(f.records.get(id));
  await assert.rejects(f.store.sendRecovery(id), /recoveryConfirmation/);
  const stale = options(f); f.records.get(id).email = 'changed@example.com';
  await assert.rejects(f.store.sendRecovery(id, stale), /recoveryChanged/);
  f.records.set(id, original);
  f.db.fail = true;
  await assert.rejects(f.store.sendRecovery(id, options(f)), /保存失敗/);
  assert.equal(f.deliveries.length, 0, '監査開始の保存失敗時はメールを送らない');
  assert.equal((await f.store.recoveryDetails(id)).events.length, 0);
  const first = options(f);
  await f.store.sendRecovery(id, first);
  const initialHistory = structuredClone((await f.store.recoveryDetails(id)).events);
  const restarted = new WordAccountClaimStore({ firestoreProvider: () => f.db,
    mailer: { send: async () => { throw new Error('再送してはいけない'); } } });
  await restarted.sendRecovery(id, first);
  assert.equal(f.deliveries.length, 1);
  await f.store.sendRecovery(id, { ...options(f), actor: { ...actor, email: 'second@example.com' } });
  const laterHistory = (await f.store.recoveryDetails(id)).events;
  assert.equal(laterHistory.length, 4);
  for (const event of initialHistory) assert.deepStrictEqual(laterHistory.find(e => e.id === event.id), event);
  const { recoveryEmail, ...unchanged } = f.records.get(id);
  assert.deepStrictEqual(unchanged, original, '申請の内容・画像・受付メールの状態は変えない');
  for (const failedStatus of ['failed', 'unknown']) {
    const failure = await make(); let sends = 0;
    failure.store.mailer = { send: async () => { sends++; throw { code: 'FAIL', statusCode: failedStatus === 'failed' ? 403 : 500 }; } };
    const op = options(failure);
    await assert.rejects(failure.store.sendRecovery(id, op), /recoverySend/);
    await assert.rejects(failure.store.sendRecovery(id, op), /recoverySend/);
    assert.equal(sends, 1); assert.equal(failure.records.get(id).recoveryEmail.status, failedStatus);
    assert.equal((await failure.store.recoveryDetails(id)).events.filter(e => e.status === failedStatus).length, 1);
  }
  const interrupted = await make();
  interrupted.store.mailer = { send: async message => { interrupted.deliveries.push(message); interrupted.db.fail = true; } };
  const interruptedOp = options(interrupted);
  const logs = []; const originalError = console.error;
  console.error = line => logs.push(line);
  try { await assert.rejects(interrupted.store.sendRecovery(id, interruptedOp), /recoverySave/); }
  finally { console.error = originalError; }
  await assert.rejects(interrupted.store.sendRecovery(id, interruptedOp), /recoveryBusy/);
  await assert.rejects(interrupted.store.sendRecovery(id, options(interrupted)), /recoveryBusy/);
  assert.equal(interrupted.deliveries.length, 1, '送信後の記録失敗では新規確認でも重複送信しない');
  assert.equal((await interrupted.store.recoveryDetails(id)).events.length, 1, '開始記録は残る');
  assert(logs[0].includes(interruptedOp.operationID)); assert(logs[0].includes('result_persistence_failed'));
  const legacy = await make(); legacy.records.get(id).recoveryEmail = { status: 'sent', attemptedAt: new Date() };
  assert.equal((await legacy.store.recoveryDetails(id)).events.length, 0, '過去の操作者を推測して補完しない');
  console.log('復旧メール: 確認署名・期限・宛先変更・監査の永続化・再試行・再起動・送信前後の障害を確認しました。');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
