'use strict';

const { prepareReply, resetMessage } = require('./manual_reply');

const lifetime = 30 * 60 * 1000;

function conversationKey(source) {
  // 個別トーク・グループ・複数人トークを分離し、送信者不明のときは記録しない。
  if (typeof source?.userId !== 'string' || !source.userId) return null;
  const { type, userId } = source;
  if (type === 'user') return JSON.stringify([type, userId]);
  const room = type === 'group' ? source.groupId : type === 'room' ? source.roomId : null;
  return typeof room === 'string' && room ? JSON.stringify([type, room, userId]) : null;
}

function createConversationHandler({ reply = prepareReply, now = Date.now } = {}) {
  const sessions = new Map();
  const pending = new Map();

  function forget(key) {
    clearTimeout(sessions.get(key)?.timer);
    sessions.delete(key);
  }

  function remember(key, turns, expires) {
    forget(key);
    const remaining = expires - now();
    if (remaining <= 0) return;
    const timer = setTimeout(() => sessions.delete(key), remaining);
    timer.unref();
    sessions.set(key, { turns, expires, timer });
  }

  async function processMessage(key, text, received, send) {
    const session = sessions.get(key);
    if (session && session.expires <= received) forget(key);
    const history = sessions.get(key)?.turns || [];
    if (text.normalize('NFKC').trim() === 'リセット') {
      forget(key);
      await send(resetMessage(history.at(-1)?.language));
      return;
    }
    const result = await reply(text, { history });
    await send(result.text);
    // LINEに返信できた組だけを、質問を受け取った時刻から30分保持する。
    if (key && result.turn) remember(key, [...history.slice(-2), result.turn], received + lifetime);
  }

  return async (event, send) => {
    const key = conversationKey(event.source);
    const text = event.message.text;
    const received = now();
    if (!key) return processMessage(null, text, received, send);

    // 別のWebhookで続きやリセットが届いても、同じ会話だけは受信順に処理する。
    const run = () => processMessage(key, text, received, send);
    const task = (pending.get(key) || Promise.resolve()).then(run, run);
    pending.set(key, task);
    try {
      await task;
    } finally {
      if (pending.get(key) === task) pending.delete(key);
    }
  };
}

module.exports = { createConversationHandler };
