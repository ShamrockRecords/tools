const assert = require('assert');
const http = require('http');
const zlib = require('zlib');
const { once } = require('events');
const { setTimeout: delay } = require('timers/promises');
const express = require('express');
const { createRequire } = require('module');
// Firebaseが実際に利用するWebSocket実装を、依存関係の配置に依存せず検証する。
const databaseRequire = createRequire(require.resolve('@firebase/database-compat'));
const WebSocket = createRequire(databaseRequire.resolve('@firebase/database'))('faye-websocket');

function request(server, path, data, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: server.address().port, path,
      method: data ? 'POST' : 'GET', agent: false,
      headers: { ...(data ? { 'Content-Length': data.length } : {}), ...headers },
    }, res => {
      const chunks = [];
      res.on('error', reject);
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.setTimeout(3000, () => req.destroy(new Error('HTTP検証がタイムアウトしました')));
    req.end(data);
  });
}

async function checkBodyParser(server) {
  const json = Buffer.from(JSON.stringify({ text: '音声認識の動作確認', count: 1 }));
  for (const [encoding, body] of [
    ['identity', json], ['gzip', zlib.gzipSync(json)], ['deflate', zlib.deflateSync(json)],
  ]) {
    const response = await request(server, '/json', body, {
      'Content-Type': 'application/json', 'Content-Encoding': encoding,
    });
    assert.equal(response.status, 200);
    assert.deepStrictEqual(JSON.parse(response.text), JSON.parse(json));
  }
  const form = await request(server, '/form', zlib.gzipSync('text=%E6%97%A5%E6%9C%AC%E8%AA%9E'), {
    'Content-Type': 'application/x-www-form-urlencoded', 'Content-Encoding': 'gzip',
  });
  assert.equal(form.status, 200);
  assert.deepStrictEqual(JSON.parse(form.text), { text: '日本語' });

  // GHSA-27r3-jxmh-p828: 展開完了後の余分なデータでプロセスが落ちないことを確認する。
  // localhostだけに送信し、展開処理が完了してからも次のリクエストを処理できることを確認する。
  const trailing = Buffer.concat([zlib.gzipSync(json), Buffer.from([0]), Buffer.alloc(128 * 1024, 0x58)]);
  const response = await request(server, '/json', trailing, {
    'Content-Type': 'application/json', 'Content-Encoding': 'gzip',
  });
  assert.equal(response.status, 200);
  assert.deepStrictEqual(JSON.parse(response.text), JSON.parse(json));
  await delay(200);
  assert.equal((await request(server, '/health')).text, 'ok');
  const invalid = await request(server, '/json', Buffer.from('invalid gzip'), {
    'Content-Type': 'application/json', 'Content-Encoding': 'gzip',
  });
  assert.equal(invalid.status, 400);
  assert.equal((await request(server, '/health')).status, 200);
}

async function checkWebSocket(server) {
  await new Promise((resolve, reject) => {
    const client = new WebSocket.Client(`ws://127.0.0.1:${server.address().port}/socket`);
    const timer = setTimeout(() => {
      client.close();
      reject(new Error('WebSocket検証がタイムアウトしました'));
    }, 3000);
    const expected = ['日本語の文字起こし', Buffer.from([0, 1, 127, 255])];
    let received = 0;
    client.on('open', () => expected.forEach(data => client.send(data)));
    client.on('message', event => {
      try {
        assert.deepStrictEqual(event.data, expected[received]);
        received += 1;
        if (received === expected.length) client.close(1000, '完了');
      } catch (error) {
        clearTimeout(timer);
        client.close();
        reject(error);
      }
    });
    client.on('error', event => { clearTimeout(timer); reject(new Error(event.message)); });
    client.on('close', event => {
      clearTimeout(timer);
      try {
        assert.equal(received, expected.length);
        assert.equal(event.code, 1000);
        resolve();
      } catch (error) { reject(error); }
    });
  });
}

async function main() {
  const app = express();
  app.use(express.json({ limit: '1mb', verify(req, res, buffer) { req.rawBody = buffer; } }));
  app.use(express.urlencoded({ extended: false, limit: '1mb' }));
  app.post('/json', (req, res) => {
    assert.deepStrictEqual(JSON.parse(req.rawBody), req.body);
    res.json(req.body);
  });
  app.post('/form', (req, res) => res.json(req.body));
  app.get('/health', (req, res) => res.send('ok'));
  app.use((error, req, res, next) => res.status(error.status || 500).end());
  const server = http.createServer(app);
  const sockets = new Set();
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  server.on('upgrade', (req, socket, head) => {
    const peer = new WebSocket(req, socket, head);
    peer.on('message', event => peer.send(event.data));
    peer.on('error', () => peer.close());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await checkBodyParser(server);
    await checkWebSocket(server);
    console.log('依存ライブラリ検証: 圧縮JSON・フォーム、余剰データ後の生存、不正gzip、WebSocketの文字・バイナリ送受信を確認');
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
