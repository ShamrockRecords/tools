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

// 端末名を取り除いたあとの短い返答と、対象を明示しない聞き返しを区別する。
const deviceAnswer = /^(?:版)?(?:を使っています|の場合[はも]?|なら|では|だと|は|も|whatabout|howabout|on|iuse|呢|에서는|에서|입니다|은|는|요)?(?:どう)?(?:ですか?)?$/;
const repeatQuestion = /^(?:それは?|どこ(?:ですか)?|どうやって|もう一度|続き|(?:もう少し)?詳しく(?:教えて)?(?:ください)?|more|tellmemore|how|where|再说一次|再說一次|详细一点|詳細一點|자세히|다시)$/;
const continuation = /^(?:それ|その|そこ|これ|この|では|じゃあ|what about|how about|and |那|그럼|그러면)|も含|も一緒|も必要|もでき|[はも][?？]?$|\b(?:also|too|instead|it|that)\b|呢|也可以|一起|도요|는요|은요/i;

function question(text, previous) {
  const clean = text.normalize('NFKC').trim();
  let language = languageOf(clean);
  let os = Object.keys(systems).filter(name => systems[name].test(clean));
  const mobile = os.some(s => ['iOS', 'Android'].includes(s)) || /スマホ|スマートフォン|モバイル版|アプリ版|手机|手機|스마트폰|\bmobile\b/i.test(clean);
  const pc = os.some(s => ['Mac', 'Windows'].includes(s)) || /\bpc\b|パソコン|电脑|電腦|데스크톱|\bdesktop\b/i.test(clean);
  let editions = mobile === pc ? ['app', 'pc'] : [mobile ? 'app' : 'pc'];
  const query = clean.replace(/ud\s*(?:トーク|talk)|\bpc\b|パソコン|スマホ|スマートフォン|モバイル版|アプリ版|手机|手機|电脑|電腦|스마트폰|데스크톱|\b(?:desktop|mobile)\b/gi, ' ');
  const subject = os.reduce((q, name) => q.replace(systems[name], ' '), query);
  let watch = /watch|ウォッチ|手表|手錶|워치/i.test(clean);
  let resume = false;
  let followUp = false;
  if (previous) {
    const short = normalize(subject);
    const deviceOnly = (mobile || pc) && deviceAnswer.test(short);
    // OS名だけの回答や「CSV?」などは直前の案内言語を維持する。
    if (deviceOnly || /^(?:csv|html|zip|pdf|amivoice|qr|[0-9]+)$/i.test(short)) {
      language = previous.language;
    }
    if (!mobile && !pc) {
      os = previous.os;
      editions = previous.editions;
    }
    resume = deviceOnly || repeatQuestion.test(short);
    followUp = resume || continuation.test(clean);
    if (followUp && !mobile && !pc) watch = previous.watch;
  }
  return { language, os, editions, watch, query: subject, resume, followUp };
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

function eligible(topic, context) {
  return topic.body.trim() &&
    (!context.os.length || !Object.hasOwn(systems, topic.tag) || context.os.includes(topic.tag));
}

function rankTopics(topics, context) {
  const terms = keywords(context);
  if (!terms.length) return [];
  const phrase = terms.join('');
  const matches = [];
  const seenPages = new Set();
  for (const topic of topics) {
    const { title, page, body, tag, path } = topic;
    if (!eligible(topic, context)) continue;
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

// 過去の回答を根拠にせず、毎回指定言語の現行の索引から取り直す。
function conversationTopics(rows, context, history) {
  if (!context.followUp) return rankTopics(rows, context);
  const last = history.at(-1);
  const original = history.findLast(turn => !turn.resume);
  let query = context.resume && original ? question(original.question).query : context.query;
  // 追加質問で使われる表現を、マニュアルの項目名にも合わせる。
  query = query.replace(/翻译/g, '译文').replace(/翻譯/g, '譯文')
    .replace(/(도요|는요|은요)[?？]?$/, '').replace(/\btranslations\b/gi, 'translation');
  const ranked = rankTopics(rows, { ...context, query });
  const references = last.references.filter(ref => ref.edition === rows[0]?.edition);
  if (!references.length) return ranked;

  // 端末だけが変わった場合も同じ章を探す。旧端末の項目は候補から外す。
  const files = new Set(references.map(ref => ref.path.split('#')[0]));
  for (const row of ranked) {
    if (files.has(row.path.split('#')[0])) row.score += 16;
  }
  ranked.sort((a, b) => b.score - a.score);
  if (!context.resume || last.os.join() !== context.os.join()) return ranked;

  const cited = row => references.some(ref =>
    ref.path === row.path && ref.tag === row.tag && ref.title === row.title);
  const pinned = rows.filter(row => eligible(row, context) && cited(row));
  return [...pinned, ...ranked.filter(row => !cited(row))];
}

module.exports = { question, rankTopics, conversationTopics };
