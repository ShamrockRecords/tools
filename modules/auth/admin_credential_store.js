const crypto = require('crypto');
const { getFirestore } = require('../firestore');
const { mojidasCollection } = require('../mojidas_firestore');
const { loadAdminCredentials, normalizeEmail, createAdminPasswordHash, verifyPassword,
  AdminAuthConfigurationError } = require('./admin_credentials');

function failure(code) { return Object.assign(new Error(code), { code }); }

// 変更後はFirestoreを正とする。読込・署名検証失敗時に環境変数へ戻さない。
class AdminCredentialStore {
  constructor({ persistent = false, firestoreProvider = getFirestore, env = process.env, now = Date.now } = {}) {
    this.persistent = persistent;
    this.firestoreProvider = firestoreProvider;
    this.env = env;
    this.now = now;
    this.memory = null;
  }

  document() { return mojidasCollection(this.firestoreProvider(), 'adminCredentials').doc('server-admin'); }

  signature(row) {
    if (!this.env.SESSION_SECRET) throw new AdminAuthConfigurationError('管理者認証の設定を確認してください。');
    return crypto.createHmac('sha256', this.env.SESSION_SECRET)
      .update('mojidas-admin-credentials-v1\n')
      .update(JSON.stringify([row.schemaVersion, row.email, row.passwordHash, row.version, row.updatedAt]))
      .digest('hex');
  }

  resolve(row) {
    if (row === null) {
      const initial = loadAdminCredentials(this.env);
      return { ...initial, version: 'env-' + crypto.createHash('sha256')
        .update(JSON.stringify([initial.email, initial.passwordHash])).digest('hex') };
    }
    if (!row || row.schemaVersion !== 1 || row.email !== normalizeEmail(this.env.ADMIN_EMAIL)
      || typeof row.passwordHash !== 'string' || !/^[a-f0-9-]{36}$/.test(row.version || '')
      || !Number.isFinite(Date.parse(row.updatedAt)) || !/^[a-f0-9]{64}$/.test(row.signature || '')
      || !crypto.timingSafeEqual(Buffer.from(row.signature, 'hex'), Buffer.from(this.signature(row), 'hex'))) {
      throw new AdminAuthConfigurationError('管理者認証の保存情報を確認してください。');
    }
    const credentials = loadAdminCredentials({ ADMIN_EMAIL: row.email, ADMIN_PASSWORD_HASH: row.passwordHash });
    return { ...credentials, version: row.version };
  }

  async current() {
    if (!this.persistent) return this.resolve(this.memory);
    const snapshot = await this.document().get();
    return this.resolve(snapshot.exists ? snapshot.data() : null);
  }

  async verify(email, password) {
    if (typeof email !== 'string' || typeof password !== 'string' || password.length > 1024) return null;
    const current = await this.current();
    const matches = verifyPassword(password, current.passwordHash);
    const actual = Buffer.from(normalizeEmail(email)), expected = Buffer.from(current.email);
    return matches && actual.length === expected.length && crypto.timingSafeEqual(actual, expected)
      ? { email: current.email, credentialVersion: current.version } : null;
  }

  async isCurrent(user) {
    const current = await this.current();
    return user?.email === current.email && user?.credentialVersion === current.version;
  }

  async changePassword({ email, credentialVersion, currentPassword, newPassword }) {
    if (typeof currentPassword !== 'string' || currentPassword.length > 1024
      || typeof newPassword !== 'string' || newPassword.length < 8 || newPassword.length > 1024) {
      throw failure('INVALID_ADMIN_PASSWORD');
    }
    const check = row => {
      const current = this.resolve(row);
      if (email !== current.email || credentialVersion !== current.version) throw failure('STALE_ADMIN_CREDENTIALS');
      if (!verifyPassword(currentPassword, current.passwordHash)) throw failure('WRONG_ADMIN_PASSWORD');
      if (verifyPassword(newPassword, current.passwordHash)) throw failure('UNCHANGED_ADMIN_PASSWORD');
    };
    // 高負荷なハッシュ生成の前に本人確認する。transaction内でも世代・現在のパスワードを検査する。
    const before = await this.current();
    if (email !== before.email || credentialVersion !== before.version) throw failure('STALE_ADMIN_CREDENTIALS');
    if (!verifyPassword(currentPassword, before.passwordHash)) throw failure('WRONG_ADMIN_PASSWORD');
    if (verifyPassword(newPassword, before.passwordHash)) throw failure('UNCHANGED_ADMIN_PASSWORD');
    const next = { schemaVersion: 1, email, passwordHash: createAdminPasswordHash(newPassword),
      version: crypto.randomUUID(), updatedAt: new Date(this.now()).toISOString() };
    next.signature = this.signature(next);
    if (this.persistent) {
      const ref = this.document();
      await this.firestoreProvider().runTransaction(async tx => {
        const snapshot = await tx.get(ref);
        check(snapshot.exists ? snapshot.data() : null);
        tx.set(ref, next);
      });
    } else {
      check(this.memory);
      this.memory = next;
    }
    return { email, credentialVersion: next.version };
  }
}

module.exports = { AdminCredentialStore };
