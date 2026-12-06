const assert = require('assert');
const { AdminAuthAudit, auditAttemptID, beginAdminAuthAttempt, RETENTION_MS } = require('../modules/auth/admin_auth_audit');

function fixtureDB() {
  const rows = new Map();
  return { rows, collection(path) {
    assert.equal(path, 'Mojidas/production/adminAuthEvents');
    return { doc: id => ({ async create(row) {
      assert(!rows.has(id), '既存履歴を上書きしない');
      rows.set(id, structuredClone(row));
    } }) };
  } };
}
function fixtureRequest() {
  return {
    ip: '::ffff:198.51.100.20', socket: { remoteAddress: '127.0.0.1' }, method: 'POST',
    originalUrl: '/admin/login?password=QUERY_SECRET',
    sessionID: 'SESSION_SECRET', session: { cookie: { value: 'COOKIE_SECRET' } },
    body: { email: 'INPUT_EMAIL_SECRET', password: 'PASSWORD_SECRET', code: 'OTP_SECRET', csrf: 'CSRF_SECRET' },
    get: name => ({
      'User-Agent': 'Browser\r\ncontrol\u0000' + 'x'.repeat(300),
      'Cookie': 'COOKIE_SECRET', 'Authorization': 'TOKEN_SECRET', 'X-Forwarded-For': '203.0.113.99',
    })[name],
  };
}

async function unit() {
  const db = fixtureDB(), logs = [], warnings = [];
  let now = Date.parse('2026-12-06T00:00:00Z');
  const audit = new AdminAuthAudit({ persistent: true, firestoreProvider: () => db, now: () => now,
    adminEmail: ' ADMIN@example.invalid ', log: row => logs.push(structuredClone(row)), warn: row => warnings.push(row) });
  const req = fixtureRequest();
  beginAdminAuthAttempt(req, {}, () => {});
  const attempt = auditAttemptID(req);
  const before = JSON.stringify({ body: req.body, session: req.session });
  await audit.record(req, 'password_verified');
  await audit.record(req, 'code_sent');
  const next = fixtureRequest();
  next.originalUrl = '/admin/verify-code';
  next.session = { adminPending: { id: 'CHALLENGE_SECRET', csrf: 'CSRF_SECRET', auditAttemptID: attempt } };
  await audit.record(next, 'code_rejected', 'csrf_rejected');
  next.session = { adminUser: { auditAttemptID: attempt } };
  await audit.record(next, 'login_succeeded');
  assert.equal(db.rows.size, 4);
  assert.deepEqual(Object.keys(logs[0]).sort(), [
    'schemaVersion', 'eventID', 'requestID', 'attemptID', 'occurredAt', 'expiresAt', 'event', 'reason',
    'adminEmail', 'sourceIP', 'userAgent', 'method', 'route',
  ].sort(), '許可した項目以外をログへ保存しない');
  assert(logs.every(row => row.attemptID === attempt && row.sourceIP === '198.51.100.20'));
  assert.equal(logs[0].requestID, logs[1].requestID);
  assert.notEqual(logs[1].requestID, logs[2].requestID);
  assert.equal(new Set(logs.map(row => row.eventID)).size, 4);
  assert(logs.every(row => row.expiresAt.getTime() - row.occurredAt.getTime() === RETENTION_MS));
  assert.equal(logs[0].adminEmail, 'admin@example.invalid');
  assert.equal(logs[0].userAgent.length, 200);
  assert(!/[\r\n\u0000]/.test(logs[0].userAgent));
  assert.equal(JSON.stringify({ body: req.body, session: req.session }), before);
  const serialized = JSON.stringify([...db.rows.values(), ...logs, ...warnings]);
  for (const secret of ['QUERY_SECRET', 'SESSION_SECRET', 'COOKIE_SECRET', 'INPUT_EMAIL_SECRET',
    'PASSWORD_SECRET', 'OTP_SECRET', 'CSRF_SECRET', 'TOKEN_SECRET', 'CHALLENGE_SECRET']) assert(!serialized.includes(secret), secret);
  assert(!serialized.includes('203.0.113.99'), '転送ヘッダー先頭を直接信用しない');
  await audit.record(req, 'UNKNOWN_SECRET');
  assert.equal(logs.length, 4);
  await audit.record({ ...req, originalUrl: '/admin/users/SECRET_ID?secret=x' }, 'session_expired', 'SECRET_ERROR');
  assert.equal(logs.at(-1).route, null);
  assert.equal(logs.at(-1).reason, null);

  const failed = new AdminAuthAudit({ persistent: true, firestoreProvider() { throw new Error('PRIVATE_ERROR'); },
    log: row => logs.push(row), warn: row => warnings.push(row) });
  await failed.record(req, 'password_rejected', 'invalid_credentials');
  assert(warnings.some(row => row.reason === 'storage_failed'));
  assert(!JSON.stringify(warnings).includes('PRIVATE_ERROR'));

  const resolves = [], slowLogs = [], slowWarnings = [];
  const slow = new AdminAuthAudit({ persistent: true, maxPendingWrites: 2, writeTimeoutMs: 5,
    log: row => slowLogs.push(row), warn: row => slowWarnings.push(row),
    firestoreProvider: () => ({ collection: () => ({ doc: () => ({
      create: () => new Promise(resolve => resolves.push(resolve)),
    }) }) }),
  });
  for (let i = 0; i < 4; i++) await slow.record(fixtureRequest(), 'password_rejected');
  assert.equal(slow.pendingWrites.size, 2);
  assert.equal(slowLogs.length, 4, 'DB書込の上限時も全イベントをサーバーログへ残す');
  assert.equal(slowWarnings.filter(row => row.reason === 'storage_capacity').length, 1);
  resolves.forEach(resolve => resolve());
  await Promise.all([...slow.pendingWrites]);
  assert.equal(slow.pendingWrites.size, 0);

  const limitedDB = fixtureDB(), limitedLogs = [];
  const limited = new AdminAuthAudit({ persistent: true, firestoreProvider: () => limitedDB, now: () => now,
    maxWritesPerMinute: 1, log: row => limitedLogs.push(row), warn() {} });
  await limited.record(fixtureRequest(), 'password_rejected');
  await limited.record(fixtureRequest(), 'password_rejected');
  assert.equal(limitedDB.rows.size, 1); assert.equal(limitedLogs.length, 2);
  now += 60000;
  await limited.record(fixtureRequest(), 'password_verified');
  assert.equal(limitedDB.rows.size, 2);

  const unavailable = new AdminAuthAudit({ persistent: true, firestoreProvider() { throw Error('PRIVATE_ERROR'); },
    log() { throw Error('PRIVATE_ERROR'); }, warn() { throw Error('PRIVATE_ERROR'); } });
  await unavailable.record(req, 'login_failed', 'internal_error');
  console.log('管理者認証監査: 永続保存、関連付け、秘密除外、IP、障害、遅延、書込上限を確認');
}
if (require.main === module) unit().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = { fixtureDB };
