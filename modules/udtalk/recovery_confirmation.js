const crypto = require('crypto');
const net = require('net');

const TTL_MS = 15 * 60 * 1000;
const OPERATION_PATTERN = /^[a-f0-9]{32}$/;

function claimDigest(claim) {
  return crypto.createHash('sha256').update(JSON.stringify([
    claim.accountName, claim.email, claim.words, claim.fingerprint || null,
  ])).digest('hex');
}

function signature(secret, id, payload) {
  return crypto.createHmac('sha256', secret).update(`${id}:${payload}`).digest('hex');
}

function issueConfirmation(session, id, claim, now = Date.now()) {
  if (!session.udtalkRecoverySecret) session.udtalkRecoverySecret = crypto.randomBytes(32).toString('hex');
  const operationID = crypto.randomBytes(16).toString('hex');
  const payload = `${operationID}.${now + TTL_MS}.${claimDigest(claim)}`;
  return `${payload}.${signature(session.udtalkRecoverySecret, id, payload)}`;
}

function verifyConfirmation(session, id, token, now = Date.now()) {
  if (!session.udtalkRecoverySecret || typeof token !== 'string' || token.length > 240) return null;
  const parts = token.split('.');
  const [operationID, expires, digest, mac] = parts;
  if (parts.length !== 4 || !OPERATION_PATTERN.test(operationID) || !/^\d{13}$/.test(expires)
      || !/^[a-f0-9]{64}$/.test(digest) || !/^[a-f0-9]{64}$/.test(mac)
      || Number(expires) <= now || Number(expires) > now + TTL_MS) return null;
  const expected = signature(session.udtalkRecoverySecret, id, parts.slice(0, 3).join('.'));
  if (!crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return null;
  return { operationID, digest };
}

// 操作者は認証済みセッションと接続情報からのみ取得し、リクエスト本文は使用しない。
function recoveryActor(req) {
  const clean = (value, max) => typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, max) : '';
  const rawIP = req.ip || req.socket?.remoteAddress || '';
  const ip = rawIP.startsWith('::ffff:') && net.isIP(rawIP.slice(7)) === 4 ? rawIP.slice(7) : rawIP;
  return {
    email: clean(req.session.adminUser.email, 254),
    loginAttemptID: clean(req.session.adminUser.auditAttemptID, 64),
    ip: net.isIP(ip) ? ip : '',
    userAgent: clean(req.get('user-agent'), 200),
  };
}

module.exports = { claimDigest, issueConfirmation, verifyConfirmation, recoveryActor, OPERATION_PATTERN };
