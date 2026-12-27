'use strict';

// 生成済みの静的サイトをそのまま使い、公開前にBotの参照先と照合する。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createIndexStore } = require('../modules/line/manual_index');
const { createConversationHandler } = require('../modules/line/conversation');
const { prepareReply, makeReplyContent } = require('../modules/line/manual_reply');

const [app, pc] = process.argv.slice(2);
assert.ok(app && pc, 'node tests/line_manual_sites.js <アプリ版のhtml> <PC版のweb>');
const roots = { app, pc };
const load = createIndexStore({ request: async url => {
  const match = /^https:\/\/service\.udtalk\.jp\/apps\/udtalk-(app|pc)\/(.*)$/.exec(url);
  return new Response(fs.readFileSync(path.join(roots[match[1]], match[2])));
} });

function manualLink(reply) {
  const videos = reply.split('\n').filter(line => line.startsWith('https://www.youtube.com/'));
  assert.ok(videos.length <= 1);
  return reply.split('\n').filter(line => line.startsWith('https://service.udtalk.jp/')).at(-1);
}

async function check() {
  const pages = new Map();
  let count = 0;
  let clips = 0;
  const structure = {};
  for (const lang of ['ja', 'en', 'zh-Hans', 'zh-Hant', 'ko']) {
    for (const edition of ['app', 'pc']) {
      const topics = await load(edition, lang);
      assert.ok(topics.length, edition + '/' + lang);
      const keys = topics.map(t => [t.path, t.video, ['iOS', 'Android', 'Mac', 'Windows'].includes(t.tag) ? t.tag : '']);
      if (lang === 'ja') structure[edition] = keys;
      else assert.deepEqual(keys, structure[edition]);
      for (const topic of topics) {
        const url = new URL(topic.url);
        const prefix = '/apps/udtalk-' + edition + '/' + (lang === 'ja' ? '' : lang + '/');
        assert.ok(url.pathname.startsWith(prefix));
        assert.equal(url.search, lang === 'ja' ? '?lang=ja' : '');
        const file = path.join(roots[edition], url.pathname.slice(('/apps/udtalk-' + edition + '/').length));
        if (!pages.has(file)) pages.set(file, fs.readFileSync(file, 'utf8'));
        const page = pages.get(file);
        assert.ok(page.includes('lang="' + lang + '"'), file);
        assert.ok(page.includes('assets/search-index.js'), file);
        if (url.hash) assert.ok(page.includes('id="' + url.hash.slice(1) + '"'), topic.url);
        if (topic.video) {
          const link = new URL(topic.video);
          assert.equal(link.origin, 'https://www.youtube.com');
          assert.ok(page.includes('watch?v=' + link.searchParams.get('v') + '&amp;t='), topic.video);
          clips++;
        }
        count++;
      }
    }
  }
  const cases = [
    ['iPhoneで音声認識を開始する', '/udtalk-app/speech.html?lang=ja#start-1'],
    ['How do I start a talk on my iPhone?', '/udtalk-app/en/home.html#bottom-1'],
    ['Windowsでアプリの音声を認識', '/udtalk-pc/speech/index.html?lang=ja#app-audio'],
    ['Macで字幕出力する方法', '/udtalk-pc/captions/index.html?lang=ja#caption-window'],
    ['Androidで会話ログを共有するには？', '/udtalk-app/logs.html?lang=ja#formats-android'],
    ['iPhoneで会話ログを共有したい', '/udtalk-app/logs.html?lang=ja#formats-ios'],
    ['iPhoneでトークに参加する', '/udtalk-app/home.html?lang=ja#join-1'],
    ['How can I share a conversation log on Android?', '/udtalk-app/en/logs.html#formats-android'],
    ['如何在安卓上分享对话记录？', '/udtalk-app/zh-Hans/logs.html#formats-android'],
    ['如何在 iPhone 上分享對話記錄？', '/udtalk-app/zh-Hant/logs.html#formats-ios'],
    ['Android에서 대화 기록을 공유하려면?', '/udtalk-app/ko/logs.html#formats-android'],
    ['Windowsで新しい発話のショートカットは？', '/udtalk-pc/shortcuts/index.html?lang=ja#utterance-shortcuts'],
    ['Macで音声認識を始めるには？', '/udtalk-pc/speech/index.html?lang=ja#start'],
    ['How can I use speech recognition on Mac?', '/udtalk-pc/en/speech/index.html#start'],
    ['如何在Windows上使用语音识别？', '/udtalk-pc/zh-Hans/speech/index.html#start'],
    ['如何在Windows開啟字幕？', '/udtalk-pc/zh-Hant/captions/index.html#caption-window'],
    ['Windows에서 음성 인식을 시작하려면 어떻게 하나요?', '/udtalk-pc/ko/speech/index.html#start'],
  ];
  for (const [prompt, expected] of cases) {
    const reply = await makeReplyContent(prompt, { load, env: {} });
    assert.ok(manualLink(reply).endsWith(expected), prompt + ' → ' + reply.slice(-120));
  }
  // 同じ質問者がOSや機能名を省いても、各言語の現行の見出しへ案内できることを確認する。
  const conversations = [
    ['ja', 'Androidで会話ログを共有したい', '翻訳も含めたいです'],
    ['en', 'How can I share a conversation log on Android?', 'Can I include translations too?'],
    ['zh-Hans', '如何在安卓上分享对话记录？', '翻译也可以一起吗？'],
    ['zh-Hant', '如何在 Android 上分享對話記錄？', '翻譯也可以一起嗎？'],
    ['ko', 'Android에서 대화 기록을 공유하려면?', '번역도요?'],
  ];
  for (const [lang, first, follow] of conversations) {
    const handle = createConversationHandler({
      reply: (text, { history }) => prepareReply(text, { history, load, env: {} }),
    });
    const ask = async text => {
      let answer;
      await handle({ source: { type: 'user', userId: 'fixture' }, message: { text } }, value => { answer = value; });
      return answer;
    };
    const base = '/udtalk-app/' + (lang === 'ja' ? 'logs.html?lang=ja' : lang + '/logs.html');
    assert.ok(manualLink(await ask(first)).endsWith(base + '#formats-android'), first);
    assert.ok(manualLink(await ask(follow)).endsWith(base + '#formats-translation'), follow);
    if (lang === 'ja') {
      assert.ok(manualLink(await ask('iPhoneでは？')).endsWith(base + '#formats-ios'));
      assert.ok((await ask('録音するには？')).includes('/recording.html?lang=ja#'));
      assert.ok(manualLink(await ask('Windowsで音声認識を始めるには？')).endsWith('/udtalk-pc/speech/index.html?lang=ja#start'));
    }
  }
  for (const [prompt, video] of [
    ['iPhoneで音声認識を開始する', 'rO2VJAhn3WU'],
    ['iPhoneでトークに参加する', '4iwvHEMKIbc'],
    ['Windowsで新しい発話のショートカットは？', 'pBgmryaE0Yw'],
    ['Androidで会話ログを共有したい', ''],
    ['Macで字幕出力する方法', ''],
  ]) {
    const reply = await makeReplyContent(prompt, { load, env: {} });
    const links = reply.split('\n').filter(line => line.startsWith('https://www.youtube.com/'));
    assert.deepEqual(links.map(url => new URL(url).searchParams.get('v')), video ? [video] : [], prompt);
  }
  const unrelated = await makeReplyContent('今日の天気はどうですか', { load, env: {} });
  assert.match(unrelated, /知りたい操作/);
  console.log(pages.size + 'ページ、' + count + '項目、動画付き' + clips + '項目、' + cases.length + '件の質問と' + conversations.length + '言語の連続質問を検証しました。');
}
check().catch(error => { console.error(error); process.exitCode = 1; });
