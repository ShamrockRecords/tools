const messages = {
  ja: require('../../locales/ja.json').udtalk.claim.suspended,
  en: require('../../locales/en.json').udtalk.claim.suspended,
};

// 不審な大量申請への対応。再開には明示的なコード変更とデプロイが必要。
const CLAIM_SUBMISSIONS_SUSPENDED = true;

function blockSuspendedClaims(req, res, next) {
  // 従来の申請機能を検証するテストだけで使用し、本番では無視する。
  const testEnabled = process.env.NODE_ENV === 'test' && req.app.locals.udtalkClaimAccessTestEnabled === true;
  if (!CLAIM_SUBMISSIONS_SUSPENDED || testEnabled) return next();
  res.set({
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex, nofollow',
  });
  return res.status(503).type('text').send(messages[req.query.lang === 'en' ? 'en' : 'ja']);
}

module.exports = { blockSuspendedClaims };
