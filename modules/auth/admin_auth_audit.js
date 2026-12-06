const crypto = require('crypto');
const { isIP } = require('net');
const { getFirestore } = require('../firestore');
const { mojidasCollection } = require('../mojidas_firestore');

const RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const CONTEXT = Symbol('adminAuthAuditContext');
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const EVENTS = new Set([
  'password_rejected', 'password_verified', 'code_sent', 'code_send_failed',
  'code_rejected', 'code_verified', 'login_succeeded', 'login_failed',
  'rate_limited', 'challenge_cancelled', 'challenge_cancel_failed',
  'logout_succeeded', 'logout_failed', 'session_expired', 'access_suspended',
  'password_changed', 'password_change_rejected', 'password_change_failed',
]);
const REASONS = new Set([
  'missing_credentials', 'invalid_credentials', 'configuration_error', 'internal_error',
  'mail_error', 'challenge_missing', 'csrf_rejected', 'invalid_expired_or_exhausted_code',
  'session_error', 'attempt_limit', 'idle_timeout', 'invalid_session', 'not_logged_in', 'emergency_shutdown',
  'credentials_changed', 'invalid_password',
]);

function auditContext(req) {
  if (!req[CONTEXT]) {
    const saved = req.session?.adminPending?.auditAttemptID || req.session?.adminUser?.auditAttemptID;
    req[CONTEXT] = {
      requestID: crypto.randomUUID(),
      attemptID: UUID.test(saved || '') ? saved : crypto.randomUUID(),
    };
  }
  return req[CONTEXT];
}

function beginAdminAuthAttempt(req, res, next) {
  req[CONTEXT] = { requestID: crypto.randomUUID(), attemptID: crypto.randomUUID() };
  next();
}

function auditAttemptID(req) { return auditContext(req).attemptID; }

function safeWrite(writer, value) {
  // ログ出力先の障害も認証可否へ影響させない。例外本文には秘密情報が含まれ得る。
  try { writer(value); } catch (_) { /* 認証処理を継続する。 */ }
}

class AdminAuthAudit {
  constructor({ persistent = false, firestoreProvider = getFirestore, now = Date.now,
    adminEmail = process.env.ADMIN_EMAIL, writeTimeoutMs = 1000,
    maxWritesPerMinute = 300, maxPendingWrites = 20,
    log = event => console.info('[AdminAuth]', JSON.stringify(event)),
    warn = event => console.warn('[AdminAuthAudit]', JSON.stringify(event)) } = {}) {
    this.persistent = persistent;
    this.firestoreProvider = firestoreProvider;
    this.now = now;
    const email = typeof adminEmail === 'string' ? adminEmail.trim().toLowerCase() : '';
    this.adminEmail = email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
    this.writeTimeoutMs = writeTimeoutMs;
    this.maxWritesPerMinute = maxWritesPerMinute;
    this.maxPendingWrites = maxPendingWrites;
    this.log = log;
    this.warn = warn;
    this.pendingWrites = new Set();
    this.window = null;
    this.count = 0;
    this.capacityReported = false;
  }

  async record(req, event, reason) {
    if (!EVENTS.has(event)) return;
    const time = this.now();
    let address = req.ip || req.socket?.remoteAddress || '';
    if (address.startsWith('::ffff:') && isIP(address.slice(7)) === 4) address = address.slice(7);
    const pathname = String(req.originalUrl || req.url || '').split('?')[0];
    const row = {
      schemaVersion: 1,
      eventID: crypto.randomUUID(),
      ...auditContext(req),
      occurredAt: new Date(time),
      expiresAt: new Date(time + RETENTION_MS),
      event,
      reason: REASONS.has(reason) ? reason : null,
      adminEmail: this.adminEmail,
      sourceIP: isIP(address) ? address : null,
      userAgent: String(req.get?.('User-Agent') || '').replace(/[\x00-\x1f\x7f]/g, '').slice(0, 200),
      method: ['GET', 'POST'].includes(req.method) ? req.method : null,
      route: /^\/admin\/(login|verify-code|cancel-code|logout|password)\/?$/.test(pathname)
        ? pathname.replace(/\/$/, '') : null,
    };
    // 要求本文、入力メール、Cookie、セッションID、コードID、例外は渡さない。
    // DBの上限・障害時にも、構造化サーバーログには各イベントを出す。
    safeWrite(this.log, row);
    if (!this.persistent) return;

    const window = Math.floor(time / 60000);
    if (this.window !== window) {
      this.window = window;
      this.count = 0;
      this.capacityReported = false;
    }
    if (this.count >= this.maxWritesPerMinute || this.pendingWrites.size >= this.maxPendingWrites) {
      if (!this.capacityReported) {
        safeWrite(this.warn, { reason: 'storage_capacity', occurredAt: new Date(time) });
        this.capacityReported = true;
      }
      return;
    }
    this.count++;
    const write = Promise.resolve()
      .then(() => mojidasCollection(this.firestoreProvider(), 'adminAuthEvents').doc(row.eventID).create(row))
      .catch(() => safeWrite(this.warn, { reason: 'storage_failed', eventID: row.eventID }))
      .finally(() => this.pendingWrites.delete(write));
    this.pendingWrites.add(write);
    let timer;
    try {
      await Promise.race([write, new Promise(resolve => {
        timer = setTimeout(() => {
          safeWrite(this.warn, { reason: 'storage_timeout', eventID: row.eventID });
          resolve();
        }, this.writeTimeoutMs);
      })]);
    } finally { clearTimeout(timer); }
  }
}

async function auditAdminAuth(req, event, reason) {
  try {
    await req.app?.locals?.adminAuthAudit?.record(req, event, reason);
  } catch (_) {
    safeWrite(value => console.warn('[AdminAuthAudit]', JSON.stringify(value)), { reason: 'audit_failed' });
  }
}

module.exports = { AdminAuthAudit, auditAdminAuth, auditAttemptID, beginAdminAuthAttempt, RETENTION_MS };
