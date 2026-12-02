// Read-only with respect to the supplied file. The SQL edit is in memory only.
const fs = require('node:fs');
const initSqlJs = require('sql.js');
const { changedBlocks, hash } = require('../incremental-sqlite-store');
(async () => {
  const original = fs.readFileSync(process.argv[2]);
  const SQL = await initSqlJs();
  const db = new SQL.Database(new Uint8Array(original));
  const integrity = db.exec('PRAGMA integrity_check')[0].values[0][0];
  const counts = {};
  for (const table of ['products', 'customer_orders', 'customer_order_items', 'sales_raw']) {
    counts[table] = db.exec(`SELECT count(*) FROM ${table}`)[0].values[0][0];
  }
  db.run('UPDATE customer_order_items SET picked_quantity=coalesce(picked_quantity,0)+1 WHERE id=(SELECT min(id) FROM customer_order_items)');
  const after = Buffer.from(db.export());
  const pages = changedBlocks(original, after);
  if (!Object.keys(pages).length) throw new Error('Offline fixture did not change');
  const bytes = Buffer.byteLength(JSON.stringify({ p_key: 'sales-analytics/sales-analytics.sqlite', p_expected_hash: hash(original), p_hash: hash(after), p_length: after.length, p_pages: pages, p_base_gzip: null }));
  console.log(JSON.stringify({ originalBytes: original.length, sha256: hash(original), integrity, counts,
    changedBlocks: Object.keys(pages).length, incrementalPayloadBytes: bytes,
    reductionPercent: 100 * (1 - bytes / original.length), maxRssKB: process.resourceUsage().maxRSS }));
  db.close();
})();
