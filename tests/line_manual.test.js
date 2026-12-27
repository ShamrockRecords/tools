'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createIndexStore, parseIndex, topicUrl } = require('../modules/line/manual_index');
const { question, rankTopics } = require('../modules/line/manual_search');
const { makeReplyContent, prepareReply } = require('../modules/line/manual_reply');

const serialize = rows => 'window.manualTopics = ' + JSON.stringify(rows) + ';\n';
const android = ['logs.html#formats-android', '会話ログ', '会話ログを共有する', '原文を共有します。', 'Android'];
const ios = ['logs.html#formats-ios', '会話ログ', '会話ログを共有する', '形式を選びます。', 'iOS'];
const source = serialize([ios, android]);
const pc = serialize([['speech/index.html#start', '音声認識', '音声認識の開始', '開始を押します。', '']]);
const env = { OPEN_AI_MODEL: 'test', OPEN_AI_KEY: 'test' };
const response = value => Response.json({ choices: [{ message: { content: JSON.stringify(value) } }] });
const load = async (edition, lang) => parseIndex(edition === 'pc' ? pc : source, edition, lang);

test('静的ファイルのJSONだけを読み、外部リンク・不正な行・空の索引を拒否する', () => {
  for (const bad of [source + 'throw 1;', 'window.manualTopics = (() => [])();', serialize([]),
    serialize([[1]]), serialize([android, null]), serialize([['a.html', '', 'x', '', '']])]) {
    assert.throws(() => parseIndex(bad, 'app', 'ja'));
  }
  for (const path of ['https://example.org/', '//example.org/a.html', '../index.html', 'a.html?redirect=x',
    'a.html#//example.org', '%2e%2e/index.html', 'en/logs.html']) {
    assert.throws(() => topicUrl('app', 'en', path));
  }
  assert.throws(() => topicUrl('pc', 'unknown'));
  assert.equal(topicUrl('pc', 'zh-Hant', 'speech/index.html#start'),
    'https://service.udtalk.jp/apps/udtalk-pc/zh-Hant/speech/index.html#start');
});

test('同時取得を束ね、10分後に再取得する。破損や通信障害では正常な旧データを維持する', async () => {
  let now = 0;
  let count = 0;
  const store = createIndexStore({ now: () => now, request: async (url, options) => {
    count++;
    assert.equal(options.redirect, 'error');
    assert.equal(url, 'https://service.udtalk.jp/apps/udtalk-app/assets/search-index.js');
    if (count === 2) return new Response('<html>メンテナンス</html>');
    if (count === 3) throw new Error('通信失敗');
    return new Response(count === 1 ? source : serialize([android]));
  } });
  const get = () => store('app', 'ja');
  const [a, b] = await Promise.all([get(), get()]);
  assert.equal(a.length, 2);
  assert.equal(a, b);
  now = 599999;
  assert.equal(await get(), a);
  assert.equal(count, 1);
  now++;
  assert.equal(await get(), a);
  now += 60000;
  assert.equal(await get(), a);
  now += 60000;
  assert.equal((await get()).length, 1);
  assert.equal(count, 4);
});

test('5言語・2版の索引を別々に扱い、質問の言語と版を選ぶ', async () => {
  const urls = [];
  const store = createIndexStore({ request: async url => {
    urls.push(url);
    return new Response(url.includes('/udtalk-pc/') ? pc : source);
  } });
  for (const [language, prompt] of [
    ['ja', '音声認識'], ['en', 'How do I join a talk?'], ['ko', '음성 인식'],
    ['zh-Hans', '如何使用语音识别？'], ['zh-Hant', '如何使用語音辨識？'],
  ]) {
    assert.equal(question(prompt).language, language);
    for (const edition of ['app', 'pc']) {
      assert.ok((await store(edition, language)).length);
      const prefix = language === 'ja' ? '' : language + '/';
      assert.equal(urls.at(-1), 'https://service.udtalk.jp/apps/udtalk-' + edition + '/' + prefix + 'assets/search-index.js');
    }
  }
  assert.equal(new Set(urls).size, 10);
  assert.deepEqual(question('スマホで翻訳').editions, ['app']);
  assert.deepEqual(question('PCで字幕').editions, ['pc']);
  assert.deepEqual(question('トークの使い方').editions, ['app', 'pc']);
  assert.deepEqual(question('iPadとWindowsで翻訳').editions, ['app', 'pc']);
  const topics = parseIndex(source, 'app', 'ja');
  for (const [os, tag] of [['Android', 'Android'], ['iPhone', 'iOS'], ['iPad', 'iOS']]) {
    assert.deepEqual(rankTopics(topics, question(os + 'で会話ログを共有する')).map(t => t.tag), [tag]);
  }
});

test('回答に該当OSの候補だけを渡し、検証済みの見出しリンクを付ける', async () => {
  let data;
  const reply = await makeReplyContent('Androidで会話ログを共有したい', {
    load, env, request: async (url, params) => {
      assert.equal(url, 'https://api.openai.com/v1/chat/completions');
      data = JSON.parse(JSON.parse(params.body).messages.at(-1).content);
      return response({ answer: '共有する原文を確認してください。', sources: [0, 0] });
    },
  });
  assert.equal(data.items.length, 1);
  assert.equal(data.items[0].body, android[3]);
  assert.equal(reply, '共有する原文を確認してください。\n\nAndroid · 会話ログを共有する\n' +
    'https://service.udtalk.jp/apps/udtalk-app/logs.html?lang=ja#formats-android');
});

test('AI停止・不正な回答では原文を使用し、根拠がないときは操作を創作しない', async () => {
  for (const request of [async () => response({ answer: '偽の回答', sources: [8] }),
    async () => response({ answer: 'https://example.org/', sources: [0] }),
    async () => new Response('内部エラー', { status: 500 }), async () => { throw new Error('エラー'); }]) {
    const reply = await makeReplyContent('Windowsで音声認識を開始', { load, env, request });
    assert.match(reply, /^開始を押します。/);
    assert.ok(reply.endsWith('speech/index.html?lang=ja#start'));
  }
  let calls = 0;
  const request = async () => { calls++; return response({ answer: '', sources: [] }); };
  const none = await makeReplyContent('明日の天気予報', { load, env, request });
  assert.match(none, /知りたい操作/);
  assert.equal(calls, 0);
  const clarify = await makeReplyContent('音声認識', { load, env, request });
  assert.match(clarify, /知りたい操作/);
  assert.equal(calls, 1);
});

test('初回取得失敗や過大なデータは検索不能として案内し、質問をAIへ転送しない', async () => {
  for (const request of [async () => new Response('x', { status: 404 }), async () => new Response('x'.repeat(2100000))]) {
    const reply = await makeReplyContent('Macで音声認識', {
      load: createIndexStore({ request }), env, request: async () => assert.fail(),
    });
    assert.match(reply, /検索できません/);
    assert.ok(reply.endsWith('/udtalk-pc/index.html?lang=ja'));
  }
});

test('旧索引と動画付きの索引を混在でき、不正な動画情報は本文を残して無視する', () => {
  const good = ['A_b-1234567', 45];
  const bad = [null, 'https://example.org/', ['A_b-1234567', -1], ['A_b-1234567', 1.5],
    ['A_b-1234567', '2'], ['A_b-1234567', 86400], ['A_b-1234567', 1, 2],
    ['X'.repeat(12), 45], ['x?foo=12345', 0], ['https://abc', 1]];
  const topics = parseIndex(serialize([ios, [...android, good], ...bad.map(clip => [...android, clip])]), 'app', 'ja');
  assert.equal(topics.length, 2 + bad.length);
  assert.equal(topics[0].video, undefined);
  assert.equal(topics[1].video, 'https://www.youtube.com/watch?v=A_b-1234567&t=45s');
  assert.ok(topics.slice(2).every(topic => topic.body === android[3] && !topic.video));
});

test('引用項目にある動画だけを最大1本添え、AI入力や会話履歴には動画を残さない', async () => {
  const rows = serialize([
    [...android, ['video-one_1', 21]],
    ['logs.html#export', '会話ログ', '会話ログを送信する', '会話ログを共有します。', 'Android', ['video-two_2', 75]],
    ['logs.html#past', '会話ログ', '過去の会話ログ', '会話ログを確認します。', 'Android'],
  ]);
  const load = async (edition, lang) => parseIndex(rows, edition, lang);
  const prompt = 'Androidで会話ログを共有する';
  const ask = sources => prepareReply(prompt, {
    load, env, request: async (url, params) => {
      assert.doesNotMatch(params.body, /video-one|video-two|youtube\.com/);
      const data = JSON.parse(JSON.parse(params.body).messages.at(-1).content);
      const ids = sources.map(title => data.items.find(row => row.title === title).id);
      return response({ answer: '操作を確認してください。', sources: ids });
    },
  });
  const both = await ask(['会話ログを送信する', android[2]]);
  assert.match(both.text, /#export/);
  assert.match(both.text, /#formats-android/);
  assert.equal(both.text.match(/youtube\.com/g).length, 1);
  assert.ok(both.text.endsWith('watch?v=video-one_1&t=21s'));
  assert.doesNotMatch(JSON.stringify(both.turn), /関連動画|video-one|video-two|youtube\.com/);
  assert.ok((await ask(['会話ログを送信する'])).text.endsWith('watch?v=video-two_2&t=75s'));
  assert.doesNotMatch((await ask(['過去の会話ログ'])).text, /youtube\.com/);
  assert.doesNotMatch((await ask([])).text, /youtube\.com/);
  const fallback = await makeReplyContent(prompt, { load, env: {} });
  assert.match(fallback, /関連動画（YouTube）\nhttps:\/\/www\.youtube\.com\/watch\?v=video-one_1&t=21s$/);
});
