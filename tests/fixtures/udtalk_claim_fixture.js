const assert = require('assert');
const { WordAccountClaimStore } = require('../../modules/udtalk/word_account_claim_store');

const screenshot = {
  mimetype: 'image/png',
  buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aP1sAAAAASUVORK5CYII=', 'base64'),
};
const validClaim = {
  accountName: 'test-account_123', email: 'owner@example.com', emailConfirmation: 'owner@example.com',
  word1: '東京', reading1: 'とうきょう', word2: '京都', reading2: 'きょうと', word3: '大阪', reading3: 'おおさか',
};

function createFixture({ mailer, adminEmail = '' } = {}) {
  const records = new Map();
  const objects = new Map();
  const paths = [];
  const deliveries = [];
  const eventCollections = new Map();
  const snapshot = (records, id) => ({ id, exists: records.has(id), data: () => records.get(id) });
  function collection(records, kind) {
    let after, limit, sortField;
    return {
      doc(id) { return { id, records,
        collection(name) {
          assert.equal(kind, 'claims'); assert.equal(name, 'recoveryMailEvents');
          if (!eventCollections.has(id)) eventCollections.set(id, new Map());
          return collection(eventCollections.get(id), 'events');
        },
        get: async () => snapshot(records, id), update: async data => {
          if (db.failUpdate) { db.failUpdate = false; throw new Error('更新失敗'); }
          assert(records.has(id));
          records.set(id, { ...records.get(id), ...data });
        },
      }; },
      orderBy(field, direction) {
        assert.equal(field, kind === 'claims' ? 'createdAt' : 'occurredAt');
        assert.equal(direction, 'desc'); sortField = field; return this;
      },
      startAfter(cursor) { after = cursor.id; return this; },
      limit(size) { limit = size; return this; },
      async get() {
        let rows = [...records.keys()].sort((a, b) => records.get(b)[sortField] - records.get(a)[sortField] || b.localeCompare(a));
        if (after) rows = rows.slice(rows.indexOf(after) + 1);
        return { docs: rows.slice(0, limit).map(id => snapshot(records, id)) };
      },
    };
  }
  let queue = Promise.resolve();
  const db = {
    fail: false,
    collection(path) {
      paths.push(path);
      assert(/^UDTalk\/[A-Za-z0-9_-]+\/wordAccountClaims$/.test(path));
      return collection(records, 'claims');
    },
    runTransaction(callback) {
      const task = queue.then(async () => {
        const writes = [];
        const result = await callback({
          get: ref => { assert.equal(writes.length, 0, 'Firestoreでは書込前に全読込を行う'); return ref.get(); },
          create: (ref, data) => writes.push(['create', ref, data]),
          update: (ref, data) => writes.push(['update', ref, data]),
        });
        if (db.fail) { db.fail = false; throw new Error('保存失敗'); }
        for (const [operation, ref] of writes) assert.equal(ref.records.has(ref.id), operation === 'update');
        for (const [operation, ref, value] of writes) {
          ref.records.set(ref.id, operation === 'update' ? { ...ref.records.get(ref.id), ...value } : value);
        }
        return result;
      });
      queue = task.catch(() => {});
      return task;
    },
  };
  const bucket = {
    name: 'private-fixture-bucket', fail: false,
    file(path) {
      return {
        async save(buffer, options) {
          if (bucket.fail) throw new Error('画像保存失敗');
          assert.equal(options.preconditionOpts.ifGenerationMatch, 0);
          assert.equal(options.metadata.cacheControl, 'private, no-store');
          if (objects.has(path)) throw Object.assign(new Error('作成済み'), { code: 412 });
          objects.set(path, { buffer, metadata: options.metadata });
        },
        getMetadata: async () => [objects.get(path).metadata],
        download: async () => [objects.get(path).buffer],
      };
    },
  };
  const store = new WordAccountClaimStore({ adminEmail, firestoreProvider: () => db, bucketProvider: () => bucket,
    mailer: mailer || { send: async message => deliveries.push(message) } });
  return { store, db, bucket, records, objects, paths, deliveries, eventCollections };
}

module.exports = { createFixture, validClaim, screenshot };
