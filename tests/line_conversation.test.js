'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createConversationHandler } = require('../modules/line/conversation');
const { prepareReply } = require('../modules/line/manual_reply');
const { parseIndex } = require('../modules/line/manual_index');

const direct = { type: 'user', userId: 'fixture-a' };
function event(text, source = direct) {
  return { source, message: { type: 'text', text } };
}

async function ask(handle, text, source) {
  let output;
  await handle(event(text, source), answer => { output = answer; });
  return output;
}

function echo({ now } = {}) {
  return createConversationHandler({
    now,
    reply: async (question, { history }) => ({
      text: history.map(t => t.question).join(','),
      turn: { question, answer: '回答', language: 'ja' },
    }),
  });
}

test('送信者ごとに直近3往復を保持し、グループ・複数人トーク・個別トークの間で共有しない', async () => {
  const handle = echo();
  for (const text of ['1', '2', '3', '4']) await ask(handle, text);
  assert.equal(await ask(handle, '5'), '2,3,4');
  const other = { type: 'user', userId: 'fixture-b' };
  assert.equal(await ask(handle, '6', other), '');
  const group = { type: 'group', userId: direct.userId, groupId: '1' };
  assert.equal(await ask(handle, '7', group), '');
  assert.equal(await ask(handle, '8', { ...group, groupId: '2' }), '');
  assert.equal(await ask(handle, '9', { ...group, userId: other.userId }), '');
  assert.equal(await ask(handle, '10', { type: 'room', userId: direct.userId, roomId: '1' }), '');
  assert.equal(await ask(handle, '11', group), '7');
  for (const source of [null, {}, { type: 'group', groupId: '1' }, { type: 'room', userId: direct.userId }]) {
    assert.equal(await ask(handle, '12', source), '');
    assert.equal(await ask(handle, '13', source), '');
  }
  assert.equal(await ask(handle, '14'), '3,4,5');
});

test('最後の質問から30分でタイマーが自動消去し、会話が続けば期限を更新する', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const handle = echo({ now: () => 0 });
  const limit = 30 * 60 * 1000;
  await ask(handle, '1');
  t.mock.timers.tick(limit - 1);
  assert.equal(await ask(handle, '2'), '1');
  t.mock.timers.tick(limit - 1);
  assert.equal(await ask(handle, '3'), '1,2');
  // 質問の時刻は固定し、タイマーによる削除自体を確認する。
  t.mock.timers.tick(limit);
  assert.equal(await ask(handle, '4'), '');
});

test('タイマーが遅れても30分経過した会話を参照しない', async () => {
  let time = 10000;
  const handle = echo({ now: () => time });
  await ask(handle, '前の会話');
  time += 1800000;
  assert.equal(await ask(handle, '新しい会話'), '');
});

test('リセット単独で本人の履歴だけを消去し、リセット操作そのものは履歴に残さない', async () => {
  const handle = echo();
  const other = { type: 'user', userId: 'other' };
  await ask(handle, '1');
  await ask(handle, '2', other);
  assert.equal(await ask(handle, '設定のリセット方法は？'), '1');
  assert.match(await ask(handle, '　リセット\n'), /リセットしました/);
  assert.equal(await ask(handle, '3'), '');
  assert.equal(await ask(handle, '4', other), '2');
});

test('返信失敗時は履歴を増やさず、並行して届く同一会話の続きとリセットは送信順に処理する', async () => {
  const handle = echo();
  await ask(handle, '1');
  await assert.rejects(handle(event('失敗'), async () => { throw new Error('送信エラー'); }));
  const gate = Promise.withResolvers();
  const first = handle(event('2'), async answer => {
    assert.equal(answer, '1');
    await gate.promise;
  });
  const next = ask(handle, '3');
  const reset = ask(handle, 'リセット');
  const after = ask(handle, '4');
  assert.equal(await ask(handle, '独立', { type: 'user', userId: 'other' }), '');
  gate.resolve();
  await first;
  assert.equal(await next, '1,2');
  assert.match(await reset, /リセットしました/);
  assert.equal(await after, '');
  assert.equal(await ask(handle, '5'), '4');
});

const rows = [
  ['logs.html#android', '会話ログ', '会話ログを共有する', 'メニューで共有を選びます。', 'Android'],
  ['logs.html#ios', '会話ログ', '会話ログを共有する', '共有形式を選びます。', 'iOS'],
  ['logs.html#translated', '会話ログ', '翻訳と時刻を含める', 'メール送信を選びます。', 'Android'],
  ['talk.html#translation', 'トーク', '翻訳', '翻訳をオンにします。', ''],
  ['recording.html#record', '録音', '録音を開始する', '録音ボタンを押します。', ''],
];
const load = async (edition, language) => {
  const data = edition === 'pc' ? [['speech/index.html#start', '音声認識', '音声認識を開始する', '開始を押します。', '']] : rows;
  return parseIndex('window.manualTopics = ' + JSON.stringify(data) + ';', edition, language);
};
function withManual(options = {}) {
  return createConversationHandler({
    reply: (text, { history }) => prepareReply(text, { history, load, env: {}, ...options }),
  });
}

test('省略された端末・話題を補い、端末変更、別の質問、リセットを優先する', async () => {
  const handle = withManual();
  assert.match(await ask(handle, 'Androidで会話ログを共有したい'), /#android$/);
  assert.match(await ask(handle, '翻訳も含めたいです'), /#translated$/);
  assert.match(await ask(handle, '録音を開始するには？'), /#record$/);
  assert.match(await ask(handle, 'もう少し詳しく'), /#record$/);
  assert.match(await ask(handle, 'Windowsで音声認識を開始する'), /udtalk-pc\/speech\/index.html\?lang=ja#start$/);
  assert.match(await ask(handle, 'iPhoneで会話ログを共有する'), /#ios$/);
  assert.match(await ask(handle, 'Android'), /logs\.html\?lang=ja#android$/);
  assert.match(await ask(handle, 'iPhoneでは？'), /#ios$/);
  assert.match(await ask(handle, '明日の天気は？'), /知りたい操作/);
  await ask(handle, 'リセット');
  assert.match(await ask(handle, '翻訳も含めたいです'), /#translation$/);
});

test('回答生成には直近3往復だけを渡し、LINEの識別子や以前のリンクを含めない', async () => {
  const inputs = [];
  const handle = withManual({
    env: { OPEN_AI_MODEL: 'test', OPEN_AI_KEY: 'test' },
    request: async (url, options) => {
      const body = JSON.parse(options.body);
      assert.doesNotMatch(options.body, /fixture-a|service\.udtalk\.jp/);
      inputs.push(JSON.parse(body.messages.at(-1).content));
      const content = JSON.stringify({ answer: '回答' + inputs.length, sources: [0] });
      return Response.json({ choices: [{ message: { content } }] });
    },
  });
  await ask(handle, 'Androidで会話ログを共有する');
  for (const n of [2, 3, 4]) await ask(handle, '会話ログを共有する ' + n);
  await ask(handle, '翻訳も含めたいです');
  assert.equal(inputs.length, 5);
  assert.deepEqual(inputs.at(-1).history.map(t => t.question), [2, 3, 4].map(n => '会話ログを共有する ' + n));
  assert.deepEqual(inputs.at(-1).history.map(t => t.answer.split('\n')[0]), ['回答2', '回答3', '回答4']);
  assert.deepEqual(inputs.at(-1).os, ['Android']);
  assert.equal(inputs.at(-1).items[0].body, 'メール送信を選びます。');
  assert.ok(inputs.at(-1).items.every(item => item.tag !== 'iOS'));
  await ask(handle, 'リセット');
  assert.equal(inputs.length, 5);
  await ask(handle, 'iPhoneで会話ログを共有する');
  assert.deepEqual(inputs.at(-1).history, []);
});
