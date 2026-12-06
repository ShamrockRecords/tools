const assert = require('assert');
const { AdminCredentialStore } = require('../modules/auth/admin_credential_store');
const { createAdminPasswordHash } = require('../modules/auth/admin_credentials');
const { credentialDB } = require('./fixtures/admin_credential_fixture');

async function main() {
  const env = { ADMIN_EMAIL: 'admin@example.invalid', SESSION_SECRET: 'isolated-signing-key',
    ADMIN_PASSWORD_HASH: createAdminPasswordHash('old-fixture-password') };
  const db = credentialDB();
  const options = { persistent: true, firestoreProvider: () => db, env };
  const first = new AdminCredentialStore(options), second = new AdminCredentialStore(options);
  const unrelated = { identity: 'other-account', contents: ['a', 'b'], related: { id: 'preserved' } };
  db.rows.set('Mojidas/production/webSessions/other', structuredClone(unrelated));
  db.rows.set('Mojidas/production/partners/other', structuredClone(unrelated));
  const initial = await first.verify('ADMIN@example.invalid', 'old-fixture-password');
  assert(initial); assert.equal(await first.verify(env.ADMIN_EMAIL, 'wrong'), null);
  const input = { ...initial, currentPassword: 'old-fixture-password', newPassword: 'new-fixture-password' };
  const before = JSON.stringify([...db.rows]);
  for (const value of [{ ...input, currentPassword: 'wrong' }, { ...input, newPassword: 'short' },
    { ...input, newPassword: 'old-fixture-password' }, { ...input, credentialVersion: 'forged' }]) {
    await assert.rejects(first.changePassword(value));
    assert.equal(JSON.stringify([...db.rows]), before);
  }
  db.failCommit = true;
  await assert.rejects(first.changePassword(input));
  assert.equal(JSON.stringify([...db.rows]), before);
  assert(await second.verify(env.ADMIN_EMAIL, 'old-fixture-password'));
  db.failCommit = false; db.retry = true;
  const results = await Promise.allSettled([first.changePassword(input), second.changePassword({ ...input, newPassword: 'parallel-fixture-password' })]);
  assert.equal(results.filter(value => value.status === 'fulfilled').length, 1);
  assert.equal(results[1].reason.code, 'STALE_ADMIN_CREDENTIALS');
  assert.equal(await second.verify(env.ADMIN_EMAIL, 'old-fixture-password'), null);
  assert.equal(await second.isCurrent(initial), false);
  const changed = await second.verify(env.ADMIN_EMAIL, 'new-fixture-password');
  assert(changed); assert.notEqual(changed.credentialVersion, initial.credentialVersion);
  assert(await new AdminCredentialStore(options).isCurrent(changed), '再起動・別プロセスで保存済みパスワードを利用');
  const path = 'Mojidas/production/adminCredentials/server-admin';
  const saved = structuredClone(db.rows.get(path));
  assert(!JSON.stringify(saved).includes('new-fixture-password'));
  assert.deepEqual(db.rows.get('Mojidas/production/webSessions/other'), unrelated);
  assert.deepEqual(db.rows.get('Mojidas/production/partners/other'), unrelated);
  for (const values of [{ passwordHash: env.ADMIN_PASSWORD_HASH }, { email: 'other@example.invalid' },
    { version: initial.credentialVersion }, { signature: '0'.repeat(64) }]) {
    db.rows.set(path, { ...saved, ...values });
    await assert.rejects(first.current(), /管理者認証/);
  }
  db.rows.set(path, saved); db.failRead = true;
  await assert.rejects(first.verify(env.ADMIN_EMAIL, 'old-fixture-password'), 'DB障害で環境変数に戻さない');
  db.failRead = false;
  assert.deepEqual(db.rows.get(path), saved);
  console.log('管理者パスワード保存: 本人確認、同時変更、再試行、保存失敗、再起動、署名改ざん、旧パスワード失効、他データ保持を確認');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
