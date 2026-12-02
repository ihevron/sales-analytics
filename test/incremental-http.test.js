const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const initSqlJs = require('sql.js');

test('real HTTP picking saves preserve SQLite clients and survive a server restart without Storage uploads', async () => {
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  db.run('CREATE TABLE customer_order_items(id INTEGER PRIMARY KEY, picked_quantity REAL); INSERT INTO customer_order_items VALUES(1,0); CREATE TABLE history(payload BLOB); INSERT INTO history VALUES(zeroblob(4194304));');
  const original = Buffer.from(db.export()); db.close();
  let state = { mode: 'incremental', hash: null, pages: {} };
  let storageUploads = 0;
  const saves = [];
  const mock = http.createServer(async (req, res) => {
    try {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      const json = (value, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
      if (req.url.startsWith('/storage/') && req.url.endsWith('/sales-analytics.sqlite')) {
        if (req.method === 'GET') return res.end(original);
        storageUploads++; res.statusCode = 500; return res.end('Unexpected full upload');
      }
      if (req.url.includes('traffic-usage-history')) { res.statusCode = 404; return res.end(); }
      if (req.url.endsWith('/rpc/sales_sqlite_read')) {
        const p = JSON.parse(bytes);
        return json(state.hash === p.p_known_hash && state.hash
          ? { mode: state.mode, hash: state.hash, unchanged: true }
          : { ...state, base_gzip: state.base_hash === p.p_known_base_hash ? null : state.base_gzip });
      }
      if (req.url.endsWith('/rpc/sales_sqlite_save')) {
        const p = JSON.parse(bytes);
        if (p.p_expected_hash !== state.hash) return json({ error: 'conflict' }, 409);
        saves.push(p);
        if (p.p_base_gzip) { state.base_hash = p.p_hash; state.base_gzip = p.p_base_gzip; state.pages = {}; }
        Object.assign(state.pages, p.p_pages);
        state.hash = p.p_hash; state.length = p.p_length;
        return json({ hash: state.hash });
      }
      if (req.url.startsWith('/rest/v1/sales_sqlite_store?')) return json([{ mode: state.mode }]);
      if (req.url.startsWith('/rest/v1/')) return json([]);
      res.statusCode = 404; res.end();
    } catch (error) { res.statusCode = 500; res.end(error.message); }
  });
  await new Promise(resolve => mock.listen(0, '127.0.0.1', resolve));
  const mockUrl = `http://127.0.0.1:${mock.address().port}`;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sales-incremental-test-'));
  let child;
  let url;
  async function start() {
    const probe = http.createServer();
    await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
    const port = probe.address().port;
    await new Promise(resolve => probe.close(resolve));
    url = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, ['server.js'], {
      cwd: path.resolve(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dir,
        SUPABASE_URL: mockUrl, SUPABASE_POSTGRES_URL: mockUrl,
        SUPABASE_SERVICE_ROLE_KEY: 'test-only', SUPABASE_POSTGRES_SERVICE_ROLE_KEY: 'test-only',
        SUPABASE_BUCKET: 'sales-analytics', SUPABASE_DB_OBJECT: 'sales-analytics.sqlite',
        ORDER_PUSH_WEBHOOK_URL: mockUrl + '/noop', PRICE_AUDIT_API_KEY: 'test-only' },
    });
    let output = '';
    child.stderr.on('data', c => { output += c; });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Startup timeout: ' + output)), 10000);
      child.stdout.on('data', c => { if (String(c).includes('Sales Analytics is running')) { clearTimeout(timer); resolve(); } });
      child.once('exit', code => { clearTimeout(timer); reject(new Error(`Exit ${code}: ${output}`)); });
    });
  }
  async function stop() {
    if (child && child.exitCode === null) {
      const done = new Promise(resolve => child.once('exit', resolve)); child.kill(); await done;
    }
  }
  try {
    await start();
    const initial = await fetch(url + '/api/db');
    assert.equal(initial.status, 200);
    assert.deepEqual(Buffer.from(await initial.arrayBuffer()), original);
    state.mode = 'paused';
    const blocked = await fetch(url + '/api/picking-changes', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ changes: [{ type: 'itemQuantity', itemId: 1, pickedQuantity: 999 }] }) });
    assert.equal(blocked.status, 503);
    assert.equal(saves.length, 1);
    // Maintenance must still allow a current export for rollback/verification.
    assert.deepEqual(Buffer.from(await (await fetch(url + '/api/db')).arrayBuffer()), original);
    state.mode = 'incremental';
    const saved = await fetch(url + '/api/picking-changes', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ changes: [{ type: 'itemQuantity', itemId: 1, pickedQuantity: 7 }] }) });
    assert.equal(saved.status, 200, await saved.text());
    assert.equal(storageUploads, 0);
    assert.equal(saves.length, 2); // initial durable checkpoint, then small delta
    assert.equal(saves[1].p_base_gzip, null);
    assert.ok(Buffer.byteLength(JSON.stringify(saves[1])) < 20000);
    const beforeRestart = Buffer.from(await (await fetch(url + '/api/db')).arrayBuffer());
    await stop(); await start();
    const afterRestart = Buffer.from(await (await fetch(url + '/api/db')).arrayBuffer());
    assert.deepEqual(afterRestart, beforeRestart);
    const restored = new SQL.Database(afterRestart);
    assert.equal(restored.exec('SELECT picked_quantity FROM customer_order_items')[0].values[0][0], 7);
    assert.equal(restored.exec('PRAGMA integrity_check')[0].values[0][0], 'ok');
    restored.close();
    const health = await (await fetch(url + '/healthz')).json();
    assert.equal(health.incrementalStorage.mode, 'incremental');
  } finally {
    await stop(); await new Promise(resolve => mock.close(resolve));
    // This directory is created by this test under the OS temp directory only.
    await fs.rm(dir, { recursive: true, force: true });
  }
});
