const { test } = require('node:test');
const assert = require('node:assert/strict');
const initSqlJs = require('sql.js');
const { IncrementalSqliteStore, hash } = require('../incremental-sqlite-store');

function databaseRpc() {
  let state = { mode: 'incremental', hash: null, pages: {}, revision: 0 };
  const calls = [];
  const rpc = async (name, p) => {
    calls.push({ name, p: structuredClone(p) });
    if (name === 'sales_sqlite_read') {
      if (state.mode === 'legacy') return { mode: state.mode };
      if (state.hash && state.hash === p.p_known_hash) return { mode: state.mode, hash: state.hash, unchanged: true };
      return { ...structuredClone(state), base_gzip: state.base_hash === p.p_known_base_hash ? null : state.base_gzip };
    }
    if (state.hash !== p.p_expected_hash) { const e = new Error('Conflict'); e.status = 409; throw e; }
    if (state.hash === p.p_hash) return { hash: state.hash, revision: state.revision };
    if (p.p_base_gzip) {
      state.base_gzip = p.p_base_gzip; state.base_hash = p.p_hash; state.pages = {};
    } else {
      state.pages = { ...state.pages, ...p.p_pages };
      for (const k of Object.keys(state.pages)) if (Number(k) * 4096 >= p.p_length) delete state.pages[k];
    }
    state.hash = p.p_hash; state.length = p.p_length; state.revision++;
    return { hash: state.hash, revision: state.revision };
  };
  return { rpc, calls, get state() { return state; } };
}

async function fixture() {
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  db.run('CREATE TABLE customer_order_items(id INTEGER PRIMARY KEY, picked_quantity REAL); INSERT INTO customer_order_items VALUES(1,0); CREATE TABLE history(payload BLOB); INSERT INTO history VALUES(zeroblob(4*1024*1024));');
  const original = Buffer.from(db.export());
  const remote = databaseRpc();
  const options = { rpc: remote.rpc, key: 'test', readLegacy: async () => original };
  return { SQL, db, original, remote, options, store: new IncrementalSqliteStore(options) };
}

test('a real SQLite picking change uploads blocks, survives restart, and preserves history', async () => {
  const f = await fixture();
  try {
    const before = await f.store.read();
    f.db.run('UPDATE customer_order_items SET picked_quantity=3 WHERE id=1');
    const after = Buffer.from(f.db.export());
    await f.store.write(after, before);
    const save = f.remote.calls.at(-1).p;
    assert.equal(save.p_base_gzip, null);
    assert.ok(Buffer.byteLength(JSON.stringify(save)) < 20000);
    assert.ok(f.store.stats.fullBytesAvoided > 4e6);
    const restarted = new IncrementalSqliteStore({ ...f.options, readLegacy: () => { throw new Error('Must not fall back to stale legacy'); } });
    const recovered = await restarted.read();
    assert.deepEqual(recovered, after);
    const restored = new f.SQL.Database(recovered);
    assert.equal(restored.exec('SELECT picked_quantity FROM customer_order_items')[0].values[0][0], 3);
    assert.equal(restored.exec('SELECT length(payload) FROM history')[0].values[0][0], 4194304);
    assert.equal(restored.exec('PRAGMA integrity_check')[0].values[0][0], 'ok');
    restored.close();
  } finally { f.db.close(); }
});

test('two writers cannot overwrite a committed newer version, including stale no-op writes', async () => {
  const f = await fixture();
  try {
    const a = await f.store.read();
    const other = new IncrementalSqliteStore(f.options);
    const b = await other.read();
    f.db.run('UPDATE customer_order_items SET picked_quantity=4');
    const next = Buffer.from(f.db.export());
    await f.store.write(next, a);
    await assert.rejects(other.write(b, b), { status: 409 });
    assert.deepEqual(await other.read(), next);
  } finally { f.db.close(); }
});

test('failed durable write never changes the acknowledged cache', async () => {
  const f = await fixture();
  try {
    const before = await f.store.read();
    f.db.run('UPDATE customer_order_items SET picked_quantity=5');
    const next = Buffer.from(f.db.export());
    const rpc = f.store.rpc;
    f.store.rpc = async (name, args) => { if (name.endsWith('_save')) throw new Error('Offline'); return rpc(name, args); };
    await assert.rejects(f.store.write(next, before), /Offline/);
    assert.deepEqual(await f.store.read(), before);
  } finally { f.db.close(); }
});

test('corrupt pages fail closed instead of returning stale or invented data', async () => {
  const f = await fixture();
  try {
    await f.store.read();
    f.remote.state.pages['0'] = Buffer.alloc(4096).toString('base64');
    const restarted = new IncrementalSqliteStore(f.options);
    await assert.rejects(restarted.read(), /Invalid SQLite|checksum/);
  } finally { f.db.close(); }
});

test('large imports checkpoint and file shrink/growth reconstruct byte-for-byte', async () => {
  const f = await fixture();
  try {
    let before = await f.store.read();
    f.db.run('DELETE FROM history; VACUUM;');
    let next = Buffer.from(f.db.export());
    await f.store.write(next, before);
    assert.deepEqual(await new IncrementalSqliteStore(f.options).read(), next);
    before = next;
    f.db.run('INSERT INTO history VALUES(randomblob(256*1024))');
    next = Buffer.from(f.db.export());
    await f.store.write(next, before);
    assert.ok(f.remote.calls.at(-1).p.p_base_gzip);
    assert.deepEqual(await new IncrementalSqliteStore(f.options).read(), next);
  } finally { f.db.close(); }
});

test('legacy mode and maintenance are explicit, RPC failure is never a legacy fallback', async () => {
  const f = await fixture();
  try {
    f.remote.state.mode = 'legacy';
    assert.equal(await f.store.read(), null);
    f.remote.state.mode = 'paused';
    assert.equal(await f.store.read(), null);
    assert.equal(f.store.mode, 'paused');
    f.store.rpc = async () => { throw new Error('Offline'); };
    await assert.rejects(f.store.read(), /Offline/);
  } finally { f.db.close(); }
});

module.exports = { databaseRpc };
