const assert = require('assert');

// transactionの失敗・再試行・全読込後のatomic commitを再現する隔離DB。
function credentialDB() {
  const rows = new Map();
  let queue = Promise.resolve();
  const snapshot = ref => ({ exists: rows.has(ref.path), data: () => structuredClone(rows.get(ref.path)) });
  const db = { rows, failRead: false, failCommit: false, retry: false,
    collection(path) {
      return { doc(id) { return { path: `${path}/${id}`, async get() {
        if (db.failRead) throw new Error('PRIVATE_DB_ERROR');
        return snapshot(this);
      } }; } };
    },
    runTransaction(callback) {
      const task = queue.then(async () => {
        const once = async commit => {
          const writes = [];
          const result = await callback({
            get: async ref => { assert.equal(writes.length, 0); return ref.get(); },
            set: (ref, row) => writes.push([ref, structuredClone(row)]),
          });
          if (commit) {
            if (db.failCommit) throw new Error('PRIVATE_DB_ERROR');
            for (const [ref, row] of writes) rows.set(ref.path, row);
          }
          return result;
        };
        if (db.retry) await once(false);
        return once(true);
      });
      queue = task.catch(() => {});
      return task;
    },
  };
  return db;
}
module.exports = { credentialDB };
