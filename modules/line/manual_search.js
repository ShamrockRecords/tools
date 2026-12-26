'use strict';

const systems = {
  iOS: /\b(?:ios|ipados|iphone|ipad|apple watch)\b|アイフォン|アイフォーン|アイパッド|아이폰|아이패드/i,
  Android: /\bandroid\b|アンドロイド|安卓|안드로이드/i,
  Mac: /\b(?:mac(?:os|book)?|mac os)\b|マック|맥/i,
  Windows: /\b(?:windows|win)(?:\s*\d+)?\b|ウィンドウズ|윈도우/i,
};

function languageOf(text) {
  if (/\p{Script=Hangul}/u.test(text)) return 'ko';
  if (/[ぁ-ゖァ-ヺ]/u.test(text)) return 'ja';
  if (/\p{Script=Han}/u.test(text)) {
    // 漢字だけの短い日本語（「音声認識」など）と中国語を区別する。
    if (/[訳声読録発続画変仮択戻]|認識|入力|出力|編集|開始|終了|設定方法/.test(text) && !/語音|如何|怎麼|怎么/.test(text)) return 'ja';
    if (/[體說譯錄麥風聲對轉臺灣啟檔辦嗎與螢顯帳號麼廣閉鍵輸變請謝無連換選擇聽軟點夠]|語音|辨識|開啟|對話|設定檔|繁體/.test(text)) return 'zh-Hant';
    if (/[请吗为识说话译体语录麦风对转台湾开动设档办与屏显账号广闭键输变谢发无连认换选择听软点够]|如何|怎么|什么|简体/.test(text)) return 'zh-Hans';
    return 'ja';
  }
  return 'en';
}

function question(text) {
  const clean = text.normalize('NFKC').trim();
  const language = languageOf(clean);
  const os = Object.keys(systems).filter(name => systems[name].test(clean));
  const mobile = os.some(s => ['iOS', 'Android'].includes(s)) || /スマホ|スマートフォン|モバイル版|アプリ版|手机|手機|스마트폰|\bmobile\b/i.test(clean);
  const pc = os.some(s => ['Mac', 'Windows'].includes(s)) || /\bpc\b|パソコン|电脑|電腦|데스크톱|\bdesktop\b/i.test(clean);
  const editions = mobile === pc ? ['app', 'pc'] : [mobile ? 'app' : 'pc'];
  const query = clean.replace(/ud\s*(?:トーク|talk)|\bpc\b|パソコン|スマホ|スマートフォン|モバイル版|アプリ版|手机|手機|电脑|電腦|스마트폰|데스크톱|\b(?:desktop|mobile)\b/gi, ' ');
  const watch = /watch|ウォッチ|手表|手錶|워치/i.test(clean);
  return { language, os, editions, watch, query: os.reduce((q, name) => q.replace(systems[name], ' '), query) };
}

const stop = new Set(('する した たい でき できます できる れる です ます ください どう すれ いい ほしい 知り 教え について やり方 方法 とき 場合 使い方 どこ あります ' +
  'the and how do can which should why would could like want get for to on my is it in of what where with please you me are from does an use using ' +
  '怎么 怎麼 如何 什么 什麼 使用 怎样 請問 请问 어떻게 하나요 있나요 알려주세요').split(' '));
const aliases = new Map(Object.entries({
  ふりがな: '読み仮名', ルビ: '読み仮名', 全画面: 'フルスクリーン',
  シェア: '共有', 書き出し: '出力', mic: 'microphone', transcription: 'recognition',
  translate: 'translation', 語音識別: '語音辨識', 话筒: '麦克风', 토크: '대화',
}));
const normalize = s => s.normalize('NFKC').toLowerCase().replace(/[\p{P}\s]/gu, '');

function keywords({ query, language }) {
  const segmenter = new Intl.Segmenter(language, { granularity: 'word' });
  const words = new Set();
  for (const { segment, isWordLike } of segmenter.segment(query.toLowerCase().replace(/アミボイス/g, 'amivoice'))) {
    if (!isWordLike || stop.has(segment)) continue;
    let word = segment;
    if (language === 'ko') word = word.replace(/(?:하려면|하는|하고|하기|에서|으로|을|를|은|는|이|가|에|의|로)$/, '');
    if (word.length < 2 && !/^[音声行色字鍵]$/.test(word)) continue;
    words.add(normalize(aliases.get(word) || word));
    if (words.size === 16) break;
  }
  return [...words].filter(Boolean);
}

function rankTopics(topics, context) {
  const terms = keywords(context);
  if (!terms.length) return [];
  const phrase = terms.join('');
  const matches = [];
  const seenPages = new Set();
  for (const topic of topics) {
    const { title, page, body, tag, path } = topic;
    if (!body.trim()) continue;
    if (context.os.length && Object.hasOwn(systems, tag) && !context.os.includes(tag)) continue;
    const file = path.split('#')[0];
    const first = path.includes('#') && !seenPages.has(file);
    if (first) seenPages.add(file);
    const heading = normalize(title);
    const chapter = normalize(page);
    const description = normalize(body);
    let score = 0;
    let count = 0;
    for (const term of terms) {
      const weight = heading === term ? 10 : heading.includes(term) ? 7 :
        description.includes(term) ? 3 : chapter.includes(term) || normalize(tag).includes(term) ? 2 : 0;
      if (weight) { score += weight; count++; }
    }
    // 本文中の一般語が1つだけ偶然一致した候補を回答に使わない。
    if (!count || (terms.length > 1 && count === 1 && score <= 3)) continue;
    const compact = normalize(title.replace(/\b(?:a|an|the)\b/gi, '')).replace(/[のにをでが]|する/g, '');
    if (heading === phrase || compact === phrase) score += 12;
    else if (terms.length > 1 && (heading.includes(phrase) || compact.includes(phrase))) score += 8;
    else if (terms.length > 1 && terms.every(t => heading.includes(t))) {
      let position = 0;
      const inOrder = terms.every(term => {
        const found = heading.indexOf(term, position);
        position = found + term.length;
        return found !== -1;
      });
      if (inOrder) score += 6;
    }
    if (terms.some(t => heading.includes(t)) && terms.some(t => !heading.includes(t)) &&
        terms.every(t => heading.includes(t) || chapter.includes(t))) score += 7;
    if (context.os.includes(tag)) score += 4;
    if (path.startsWith('menu.html') && body.length < 60) score *= 0.65;
    // 章の名前を指定された場合は、その章の最初の操作手順を優先する。
    if (chapter.length > 1 && phrase.includes(chapter)) score += first ? 20 : 4;
    else if (first && terms.every(term => chapter.includes(term))) score += 16;
    if (first && terms.length > 1 && description.includes(phrase)) score += 6;
    // アプリの音声認識はボタン名「タップして話す」で案内される。開始手順にはこの説明も含める。
    if (first && file === 'speech.html' &&
        /^(?:start|開始|开始|啟動)?(?:音声認識|speechrecognition|语音识别|語音辨識|음성인식)(?:開始|始める?|시작)?$/.test(phrase)) score += 25;
    if (path.startsWith('index.html#features')) score *= 0.5;
    if (first && count === terms.length) score += 2;
    if (path.startsWith('watch.html') && !context.watch) score *= 0.2;
    if (!path.includes('#')) score *= 0.8;
    if (path.startsWith('history/') && !/更新履歴|更新记录|更新記錄|history|버전|ver\.?\s*\d/i.test(context.query)) score *= 0.3;
    matches.push({ ...topic, score: score * count / terms.length });
  }
  return matches.sort((a, b) => b.score - a.score);
}

module.exports = { question, rankTopics };
