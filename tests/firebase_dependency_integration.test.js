// Google Cloud実行環境の自動検出でも外部メタデータサービスへ接続しない。
process.env.METADATA_SERVER_DETECTION = 'none';
const assert = require('assert');
const grpc = require('@grpc/grpc-js');
const { protos } = require('@google-cloud/firestore');
const { deleteApp } = require('firebase-admin/app');
const firebase = require('../modules/firebase_admin');

const api = protos.google.firestore.v1;
function method(name, request, response, responseStream = false) {
  return {
    path: `/google.firestore.v1.Firestore/${name}`, requestStream: false, responseStream,
    requestSerialize: value => Buffer.from(request.encode(value).finish()),
    requestDeserialize: bytes => request.decode(bytes),
    responseSerialize: value => Buffer.from(response.encode(value).finish()),
    responseDeserialize: bytes => response.decode(bytes),
  };
}

async function main() {
  // 実SDKのprotobuf/gRPCを通して、ローカルのメモリ上だけで保存・取得・削除する。
  const records = new Map();
  const timestamp = { seconds: 1700000000, nanos: 0 };
  const server = new grpc.Server();
  server.addService({
    commit: method('Commit', api.CommitRequest, api.CommitResponse),
    batchGetDocuments: method('BatchGetDocuments', api.BatchGetDocumentsRequest, api.BatchGetDocumentsResponse, true),
  }, {
    commit(call, callback) {
      for (const write of call.request.writes) {
        if (write.update) records.set(write.update.name, write.update);
        else if (write.delete) records.delete(write.delete);
      }
      callback(null, {
        commitTime: timestamp, writeResults: call.request.writes.map(() => ({ updateTime: timestamp })),
      });
    },
    batchGetDocuments(call) {
      for (const name of call.request.documents) {
        const document = records.get(name);
        call.write(document
          ? { found: { ...document, createTime: timestamp, updateTime: timestamp }, readTime: timestamp }
          : { missing: name, readTime: timestamp });
      }
      call.end();
    },
  });
  const port = await new Promise((resolve, reject) => {
    server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (error, value) => error ? reject(error) : resolve(value));
  });
  const previousHost = process.env.FIRESTORE_EMULATOR_HOST;
  process.env.FIRESTORE_EMULATOR_HOST = `127.0.0.1:${port}`;
  const app = firebase.initializeApp({ projectId: 'dependency-fixture' });
  const db = firebase.firestore();
  const timeout = setTimeout(() => {
    console.error('ローカルFirestore検証がタイムアウトしました');
    process.exit(1);
  }, 10000);
  try {
    const reference = db.collection('dependency-check').doc('sample');
    const value = { text: '文字起こしの検証', remainingSeconds: 1800, active: true, tags: ['日本語', 'テスト'] };
    await reference.set(value);
    assert.equal(records.size, 1);
    const snapshot = await reference.get();
    assert(snapshot.exists);
    assert.deepStrictEqual(snapshot.data(), value);
    await reference.delete();
    assert.equal(records.size, 0);
    assert.equal((await reference.get()).exists, false);
    console.log('Firebase依存関係検証: 実SDKの保存・取得・削除をローカルgRPCサーバーで確認（本番データへの接続なし）');
  } finally {
    clearTimeout(timeout);
    await db.terminate();
    await deleteApp(app);
    server.forceShutdown();
    if (previousHost === undefined) delete process.env.FIRESTORE_EMULATOR_HOST;
    else process.env.FIRESTORE_EMULATOR_HOST = previousHost;
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
