'use strict';

// Webサイトで配布する静的ファイルだけを読む。質問文や利用者の情報は送らない。
const bases = {
  app: 'https://service.udtalk.jp/apps/udtalk-app/',
  pc: 'https://service.udtalk.jp/apps/udtalk-pc/',
};
const languages = ['ja', 'en', 'zh-Hans', 'zh-Hant', 'ko'];
const maxBytes = 2 * 1024 * 1024;
const refreshMs = 10 * 60 * 1000;

function baseUrl(edition, language) {
  if (!Object.hasOwn(bases, edition) || !languages.includes(language)) throw new Error('未対応のマニュアル');
  return bases[edition] + (language === 'ja' ? '' : language + '/');
}

function topicUrl(edition, language, path = 'index.html') {
  const valid = edition === 'pc'
    ? /^(?:[a-z0-9-]+\/)?index\.html(?:#[\w-]+)?$/
    : /^[\w-]+\.html(?:#[\w-]+)?$/;
  if (!valid.test(path)) throw new Error('マニュアル内のリンクが不正です');
  const url = new URL(path, baseUrl(edition, language));
  if (language === 'ja') url.searchParams.set('lang', 'ja');
  return url.href;
}

// 動画の有無でマニュアル本文の検索可否を変えない。URLは固定の配信先から組み立てる。
function videoUrl(clip) {
  if (!Array.isArray(clip) || clip.length !== 2) return;
  const [id, seconds] = clip;
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{11}$/.test(id) ||
      !Number.isSafeInteger(seconds) || seconds < 0 || seconds >= 86400) return;
  return 'https://www.youtube.com/watch?v=' + id + '&t=' + seconds + 's';
}

function parseIndex(source, edition, language) {
  // ファイルをスクリプトとして実行しない。代入文の右辺にあるJSON配列だけを受け付ける。
  const prefix = 'window.manualTopics = ';
  const data = source.trim();
  if (!data.startsWith(prefix) || !data.endsWith(';')) throw new Error('検索データの形式が不正です');
  const rows = JSON.parse(data.slice(prefix.length, -1));
  if (!Array.isArray(rows) || !rows.length || rows.length > 10000) throw new Error('検索項目の件数が不正です');
  const topics = rows.map(row => {
    if (!Array.isArray(row) || (row.length !== 5 && row.length !== 6) ||
        row.slice(0, 5).some(value => typeof value !== 'string') ||
        !row[1].trim() || !row[2].trim() || row[0].length > 240 || row[1].length > 256 ||
        row[2].length > 256 || row[3].length > 16000 || row[4].length > 60) throw new Error('検索項目が不正です');
    const [path, page, title, body, tag] = row;
    return { edition, path, page, title, body, tag, url: topicUrl(edition, language, path), video: videoUrl(row[5]) };
  });
  if (!topics.some(topic => topic.body.trim())) throw new Error('説明文がありません');
  return topics;
}

async function download(url, request) {
  const response = await request(url, { redirect: 'error', signal: AbortSignal.timeout(4000) });
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw new Error('検索データを取得できません');
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.byteLength;
    if (length > maxBytes) throw new Error('検索データが大きすぎます');
    chunks.push(chunk);
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
}

function createIndexStore({ request = (...args) => fetch(...args), now = Date.now } = {}) {
  // 版と言語ごとに、最後に検証できた索引をプロセス内で共有する。
  const entries = new Map();
  return async function load(edition, language) {
    const url = baseUrl(edition, language) + 'assets/search-index.js';
    let entry = entries.get(url);
    if (!entry) {
      entry = { rows: [], next: 0 };
      entries.set(url, entry);
    }
    if (entry.next > now()) return entry.rows;
    if (!entry.pending) {
      entry.pending = download(url, request)
        .then(source => {
          entry.rows = parseIndex(source, edition, language);
          entry.next = now() + refreshMs;
        })
        .catch(() => {
          // 失敗時は旧版を維持し、未取得なら利用不可として扱う。
          entry.next = now() + 60000;
        })
        .finally(() => { entry.pending = null; });
    }
    await entry.pending;
    return entry.rows;
  };
}

module.exports = { createIndexStore, parseIndex, topicUrl };
