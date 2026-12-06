const crypto = require('crypto');
const { getFirestore } = require('../firestore');
const { udtalkCollection } = require('../udtalk_firestore');
const { SendGridMailer } = require('../email/sendgrid_mailer');
const { ClaimError } = require('./word_account_claim_store');

const CODE_MS = 10 * 60 * 1000;
const VERIFIED_MS = 60 * 60 * 1000;
const EMAIL_INTERVAL_MS = 60 * 1000;
const EMAIL_WINDOW_MS = 60 * 60 * 1000;
const IP_WINDOW_MS = 15 * 60 * 1000;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

function normalizeEmail(value) {
  if (typeof value !== 'string') throw new ClaimError('email');
  const email = value.trim();
  if (email.length > 254 || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)
    || /[\u0000-\u001f\u007f]/.test(email)) throw new ClaimError('email');
  const at = email.lastIndexOf('@');
  return email.slice(0, at + 1) + email.slice(at + 1).toLowerCase();
}

function verificationMessage(email, code, language) {
  return {
    to: email,
    subject: language === 'en' ? '[UD Talk] Verify your email for an account claim' : '【UDトーク】申請用メールアドレスの確認コード',
    text: language === 'en'
      ? `Your email verification code is ${code}.\n\nEnter it in the browser where you requested it. It expires in 10 minutes.\nYour application has not been submitted yet.\nIf you did not request this email, ignore it.\n\nUD Talk`
      : `メールアドレスの確認コードは ${code} です。\n\nコードを要求したブラウザーで入力してください。有効期限は10分です。\nこの時点では申請は受け付けていません。\n心当たりがない場合は、このメールを破棄してください。\n\nUDトーク`,
    categories: ['udtalk-claim-email-verification'],
  };
}

class ClaimEmailVerification {
  constructor({ persistent = false, firestoreProvider = getFirestore, now = Date.now,
    secret = process.env.SESSION_SECRET, mailer } = {}) {
    this.persistent = persistent;
    this.firestoreProvider = firestoreProvider;
    this.now = now;
    this.secret = secret;
    this.mailer = mailer;
    this.memory = new Map();
    this.queue = Promise.resolve();
  }

  hash(purpose, value) {
    if (!this.secret) throw new ClaimError('verificationUnavailable', 503);
    return crypto.createHmac('sha256', this.secret).update(`udtalk-claim-${purpose}\n${value}`).digest('hex');
  }

  stateKey(binding) {
    if (typeof binding !== 'string' || !/^[a-f0-9]{64}$/.test(binding)) throw new ClaimError('emailRequired', 403);
    return 'state-' + this.hash('binding', binding);
  }

  signature(row) {
    return this.hash('state', JSON.stringify([row.bindingKey, row.id, row.email, row.status, row.hash, row.attempts,
      row.createdAt, row.codeExpiresAt, row.verifiedAt, row.validUntil, row.requestID, row.claimID]));
  }

  seal(row) { return { ...row, signature: this.signature(row) }; }

  async state(tx, key) {
    const row = await tx.get(key);
    if (row && (row.bindingKey !== key || !/^[a-f0-9]{64}$/.test(row.signature || '')
      || !crypto.timingSafeEqual(Buffer.from(row.signature, 'hex'), Buffer.from(this.signature(row), 'hex')))) {
      throw new ClaimError('verificationUnavailable', 503);
    }
    return row;
  }

  transact(callback) {
    if (this.persistent) {
      const db = this.firestoreProvider();
      const ref = key => udtalkCollection(db, 'claimEmailVerifications').doc(key);
      return db.runTransaction(tx => callback({
        get: async key => { const snapshot = await tx.get(ref(key)); return snapshot.exists ? snapshot.data() : null; },
        set: (key, row) => tx.set(ref(key), row),
      }));
    }
    const task = this.queue.then(async () => {
      for (const [key, row] of this.memory) if (row.expiresAt.getTime() <= this.now()) this.memory.delete(key);
      const writes = [];
      const result = await callback({ get: async key => structuredClone(this.memory.get(key) || null),
        set: (key, row) => writes.push([key, structuredClone(row)]) });
      for (const [key, row] of writes) this.memory.set(key, row);
      return result;
    });
    this.queue = task.catch(() => {});
    return task;
  }

  async request({ binding, email: input, ip, language = 'ja' }) {
    const email = normalizeEmail(input), key = this.stateKey(binding);
    const emailKey = 'email-' + this.hash('email-limit', email.toLowerCase());
    const ipKey = 'ip-' + this.hash('ip-limit', String(ip || 'unknown').replace(/^::ffff:/, ''));
    const code = crypto.randomInt(1000000).toString().padStart(6, '0');
    const id = crypto.randomUUID();
    await this.transact(async tx => {
      const now = this.now();
      const [previous, emailRate, ipRate] = await Promise.all([this.state(tx, key), tx.get(emailKey), tx.get(ipKey)]);
      const emailCount = emailRate?.resetAt > now ? emailRate.count : 0;
      const ipCount = ipRate?.resetAt > now ? ipRate.count : 0;
      if ((previous && now - previous.createdAt < EMAIL_INTERVAL_MS) || emailRate?.nextAt > now
        || emailCount >= 5 || ipCount >= 10) throw new ClaimError('verificationRate', 429);
      const emailReset = emailRate?.resetAt > now ? emailRate.resetAt : now + EMAIL_WINDOW_MS;
      const ipReset = ipRate?.resetAt > now ? ipRate.resetAt : now + IP_WINDOW_MS;
      tx.set(emailKey, { count: emailCount + 1, nextAt: now + EMAIL_INTERVAL_MS, resetAt: emailReset, expiresAt: new Date(emailReset) });
      tx.set(ipKey, { count: ipCount + 1, resetAt: ipReset, expiresAt: new Date(ipReset) });
      tx.set(key, this.seal({ bindingKey: key, id, email, status: 'sending', hash: this.hash('code', `${id}:${code}`), attempts: 0,
        createdAt: now, codeExpiresAt: now + CODE_MS, verifiedAt: null, validUntil: null, requestID: null, claimID: null,
        expiresAt: new Date(now + CODE_MS) }));
    });
    let sent = false;
    try {
      await (this.mailer || new SendGridMailer({ fromName: 'UDトーク' })).send(verificationMessage(email, code, language));
      sent = true;
    } catch (_) { /* メール例外やコードをログに出さない。送信結果不明でも自動再送しない。 */ }
    await this.transact(async tx => {
      const row = await this.state(tx, key);
      if (row?.id === id && row.status === 'sending') tx.set(key, this.seal({ ...row,
        status: sent ? 'pending' : 'failed', hash: sent ? row.hash : null }));
    });
    if (!sent) throw new ClaimError('verificationSend', 503);
  }

  async read(binding) {
    const key = this.stateKey(binding);
    return this.transact(async tx => {
      const row = await this.state(tx, key);
      if (!row) return null;
      if (row.status === 'verified' && row.validUntil > this.now()) return {
        status: 'verified', email: row.email, requestID: row.requestID, verifiedAt: row.verifiedAt, validUntil: row.validUntil,
      };
      if (row.status === 'pending' && row.codeExpiresAt > this.now() && row.attempts < 5) return { status: 'pending', email: row.email };
      return null;
    });
  }

  async verify(binding, code) {
    const key = this.stateKey(binding);
    const requestID = crypto.randomUUID();
    return this.transact(async tx => {
      const row = await this.state(tx, key), now = this.now();
      if (!row || row.status !== 'pending' || row.codeExpiresAt <= now || row.attempts >= 5) return false;
      const matches = typeof code === 'string' && /^\d{6}$/.test(code)
        && crypto.timingSafeEqual(Buffer.from(row.hash, 'hex'), Buffer.from(this.hash('code', `${row.id}:${code}`), 'hex'));
      if (!matches) {
        tx.set(key, this.seal({ ...row, attempts: row.attempts + 1 }));
        return false;
      }
      tx.set(key, this.seal({ ...row, status: 'verified', hash: null, verifiedAt: now,
        validUntil: now + VERIFIED_MS, requestID, expiresAt: new Date(now + VERIFIED_MS) }));
      return true;
    });
  }

  async authorize(binding, requestID, claimID) {
    if (!UUID.test(requestID || '') || !/^[a-f0-9]{64}$/.test(claimID || '')) throw new ClaimError('emailRequired', 403);
    const key = this.stateKey(binding);
    return this.transact(async tx => {
      const row = await this.state(tx, key);
      if (!row || row.status !== 'verified' || row.validUntil <= this.now() || row.requestID !== requestID
        || (row.claimID && row.claimID !== claimID)) throw new ClaimError('emailRequired', 403);
      if (!row.claimID) tx.set(key, this.seal({ ...row, claimID }));
      return { email: row.email, verifiedAt: row.verifiedAt };
    });
  }

  async cancel(binding) {
    const key = this.stateKey(binding);
    await this.transact(async tx => {
      const row = await this.state(tx, key);
      if (row) tx.set(key, this.seal({ ...row, status: 'cancelled', hash: null }));
    });
  }
}

module.exports = { ClaimEmailVerification, CODE_MS, VERIFIED_MS, EMAIL_INTERVAL_MS, normalizeEmail, verificationMessage };
